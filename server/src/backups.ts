import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { ctx } from './ctx.js';
import { decrypt, decryptWithPassphrase, encrypt, newId, nodeIdFromPublicKey } from './crypto.js';
import { saveKeystore } from './keystore.js';
import type { Keystore } from './ctx.js';
import { audit, systemActor } from './audit.js';
import { getNode, reconcileHost } from './node.js';
import type { Doc } from './store/index.js';
import { DEVICE_COPY_DAYS_WITH_OFFSITE, offsiteStatus, sendOffsite } from './offsite.js';

export type BackupDoc = Doc & {
  at: string; size: number; documents: number; file: string; reason: 'scheduled' | 'manual' | 'pre-update' | 'pre-restore';
  /** File contents this backup needs, kept once each in backups/blobs (already encrypted). */
  blobs?: string[];
  /** When a sealed copy of it reached the second company (hosted nodes only). */
  offsiteAt?: string;
};

const KEEP_DAYS = 30;
const dir = () => path.join(config.dataDir, 'backups');
const blobDir = () => path.join(dir(), 'blobs');
const blobFile = (id: string) => path.join(blobDir(), id.replace(/[^a-z0-9_]/g, ''));
const SKIP = new Set(['backups', 'challenges']);

export async function createBackup(reason: BackupDoc['reason']): Promise<BackupDoc> {
  const dump = await ctx.store.dump();
  const data = Object.fromEntries(Object.entries(dump).filter(([c]) => !SKIP.has(c)));
  const documents = Object.values(data).reduce((n, docs) => n + docs.length, 0);
  const id = newId('bak');
  mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), `${id}.ldbak`);
  // Encrypted with the node's master key: backups stay safe wherever they're copied.
  writeFileSync(file, encrypt(ctx.keys.masterKey, JSON.stringify({ format: 'ldbak', v: 1, data })), { mode: 0o600 });
  // Document pages: a file's contents never change, so each is copied once and shared by every backup that needs it.
  const blobs: string[] = [];
  mkdirSync(blobDir(), { recursive: true });
  for (const f of data.files ?? []) {
    if (!existsSync(blobFile(f._id))) {
      const b = await ctx.store.getBlob(f._id);
      if (!b) continue;
      writeFileSync(blobFile(f._id), b, { mode: 0o600 });
    }
    blobs.push(f._id);
  }
  const doc: BackupDoc = { _id: id, at: new Date().toISOString(), size: statSync(file).size, documents, file: path.basename(file), reason, blobs };
  await ctx.store.insert('backups', doc);
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { lastBackupAt: doc.at });
  await prune();
  return doc;
}

async function prune() {
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  for (const b of await ctx.store.find<BackupDoc>('backups')) {
    if (new Date(b.at).getTime() < cutoff) {
      const f = path.join(dir(), b.file);
      if (existsSync(f)) unlinkSync(f);
      await ctx.store.remove('backups', b._id);
    }
  }
  const kept = new Set((await ctx.store.find<BackupDoc>('backups')).flatMap((b) => b.blobs ?? []));
  if (existsSync(blobDir())) for (const f of readdirSync(blobDir())) if (!kept.has(f)) unlinkSync(path.join(blobDir(), f));
}

/** Remember the restore: an assistant's sign-in changes every half hour, so any backup is behind it. */
async function markRestored() {
  const { getNode } = await import('./node.js');
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { restoredAt: new Date().toISOString() });
}

export async function listBackups() {
  const docs = await ctx.store.find<BackupDoc>('backups', {}, { sort: { at: -1 } });
  return docs.map((b) => ({ ...b, available: existsSync(path.join(dir(), b.file)) }));
}

export async function restoreBackup(id: string) {
  const b = await ctx.store.get<BackupDoc>('backups', id);
  if (!b) throw new Error('backup not found');
  const raw = readFileSync(path.join(dir(), b.file), 'utf8');
  const { data } = JSON.parse(decrypt(ctx.keys.masterKey, raw)) as { data: Record<string, Doc[]> };
  await createBackup('pre-restore');
  const keep = await ctx.store.dump();
  await ctx.store.restore({ ...data, backups: keep.backups, challenges: [] });
  await markRestored();
  // Bring back the contents of any page deleted since this backup.
  for (const f of data.files ?? []) {
    if (!(await ctx.store.getBlob(f._id)) && existsSync(blobFile(f._id))) await ctx.store.putBlob(f._id, readFileSync(blobFile(f._id)));
  }
}

// ── one-file backups for the owner's device ──────────────────────────────
//
// A .ldbackup file is a backup plus the document files it needs, in one JSON file, so it can be
// kept anywhere: a laptop, a USB stick, a synced folder. The data is encrypted with the master key
// exactly as on the node, and file contents were already encrypted before they were stored, so the
// file is unreadable without the recovery kit.

export type BackupBundle = { format: 'ldbackup'; v: 1; nodeId: string; at: string; documents: number; data: string; blobs: Record<string, string> };

/** How long without a copy on the owner's device before Home starts asking. */
export const DEVICE_COPY_DAYS = 7;

export async function backupBundle(id: string): Promise<{ bundle: BackupBundle; filename: string }> {
  const b = await ctx.store.get<BackupDoc>('backups', id);
  if (!b || !existsSync(path.join(dir(), b.file))) throw new Error('backup not found');
  const blobs: Record<string, string> = {};
  for (const f of b.blobs ?? []) if (existsSync(blobFile(f))) blobs[f] = readFileSync(blobFile(f)).toString('base64');
  const n = await getNode();
  const stamp = b.at.slice(0, 16).replace('T', '-').replace(':', '');
  return {
    bundle: { format: 'ldbackup', v: 1, nodeId: n._id, at: b.at, documents: b.documents, data: readFileSync(path.join(dir(), b.file), 'utf8'), blobs },
    filename: `little-dipper-${stamp}.ldbackup`,
  };
}

/** Record that a backup reached the owner's device. */
export async function markDeviceCopy(via: 'download' | 'folder') {
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { lastDeviceCopyAt: new Date().toISOString(), lastDeviceCopyVia: via });
}

export function deviceCopyStatus(n: { lastDeviceCopyAt?: string | null; lastDeviceCopyVia?: string | null; offsite?: import('./offsite.js').OffsiteState }) {
  const last = n.lastDeviceCopyAt ?? null;
  // While sealed copies are reaching a second company, a device copy is asked for monthly rather than weekly.
  const o = offsiteStatus(n);
  const days = o.available && o.healthy ? DEVICE_COPY_DAYS_WITH_OFFSITE : DEVICE_COPY_DAYS;
  return { lastAt: last, via: n.lastDeviceCopyVia ?? null, remindAfterDays: days, due: !last || Date.now() - Date.parse(last) > days * 86400_000 };
}

/**
 * Whether the owner holds a recovery kit that still works: never saved, or saved before the
 * node's signing key last changed (an older kit carries the old key), means Home asks for one.
 */
export function recoveryKitStatus(n: { recoveryKitSavedAt?: string | null; keyHistory?: { retiredAt: string }[] }) {
  const saved = n.recoveryKitSavedAt ?? null;
  const keyChanged = !!saved && (n.keyHistory ?? []).some((k) => k.retiredAt > saved);
  return { savedAt: saved, due: !saved || keyChanged, reason: !saved ? 'never' as const : keyChanged ? 'key-changed' as const : null };
}

/**
 * Restore a .ldbackup file onto this node: its data and every document file. The node must
 * already hold the same identity (on new hardware, restore the recovery kit first), since only
 * that node's master key can read it.
 */
export async function restoreBundle(raw: string) {
  const { bundle, data } = openBundle(raw, ctx.keys);
  const keep = await ctx.store.dump();
  await ctx.store.restore({ ...data, backups: keep.backups, challenges: [] });
  await markRestored();
  return putBundleFiles(bundle);
}

/** A problem with what the owner handed in; nothing has been changed when one is thrown. */
export class RestoreError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** Read and check a .ldbackup file against a node's keys. Changes nothing. */
function openBundle(raw: string, keys: Keystore) {
  let bundle: BackupBundle;
  try { bundle = JSON.parse(raw); } catch { throw new RestoreError('not_a_backup', 'That file isn’t a Little Dipper backup.'); }
  if (bundle?.format !== 'ldbackup' || typeof bundle.data !== 'string') throw new RestoreError('not_a_backup', 'That file isn’t a Little Dipper backup.');
  if (nodeIdFromPublicKey(keys.signing.publicKey) !== bundle.nodeId) throw new RestoreError('backup_mismatch', 'This backup belongs to a different Little Dipper than the recovery kit.');
  let data: Record<string, Doc[]>;
  try { ({ data } = JSON.parse(decrypt(keys.masterKey, bundle.data)) as { data: Record<string, Doc[]> }); } catch { throw new RestoreError('backup_unreadable', 'This backup can’t be read with the recovery kit’s key. It may be damaged.'); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.nodes)) throw new RestoreError('backup_unreadable', 'This backup is incomplete.');
  return { bundle, data };
}

async function putBundleFiles(bundle: BackupBundle) {
  for (const [id, b64] of Object.entries(bundle.blobs ?? {})) await ctx.store.putBlob(id, Buffer.from(b64, 'base64'));
  return { at: bundle.at, documents: bundle.documents, files: Object.keys(bundle.blobs ?? {}).length };
}

/** The kit settings Little Dipper writes. Anything else is refused, so a crafted kit can't ask scrypt for unbounded work. */
const KIT_KDF = { N: 1 << 15, r: 8, p: 1 };

/** Open a recovery kit with its passphrase. Changes nothing. */
export function openKit(kit: unknown, passphrase: string): Keystore & { nodeId: string } {
  const k = kit as { format?: string; nodeId?: string; kdf?: string; N?: number; r?: number; p?: number; salt?: string; data?: string };
  if (k?.format !== 'ldkit' || typeof k.salt !== 'string' || typeof k.data !== 'string' || typeof k.nodeId !== 'string') throw new RestoreError('not_a_kit', 'That file isn’t a Little Dipper recovery kit.');
  if (k.kdf !== 'scrypt' || k.N !== KIT_KDF.N || k.r !== KIT_KDF.r || k.p !== KIT_KDF.p) throw new RestoreError('not_a_kit', 'That recovery kit uses settings this Little Dipper doesn’t accept.');
  let secret: { signing: Keystore['signing']; masterKey: string };
  try { secret = JSON.parse(decryptWithPassphrase(passphrase, k as { salt: string; N: number; r: number; p: number; data: string })); } catch { throw new RestoreError('wrong_passphrase', 'That passphrase doesn’t open this recovery kit.'); }
  if (nodeIdFromPublicKey(secret.signing.publicKey) !== k.nodeId) throw new RestoreError('not_a_kit', 'This recovery kit is damaged: its key doesn’t match its ID.');
  return { signing: secret.signing, masterKey: secret.masterKey, nodeId: k.nodeId };
}

/**
 * Bring a node back onto a fresh, unclaimed Little Dipper from its recovery kit and a .ldbackup
 * file. Everything is checked before anything is written: a wrong passphrase, a damaged file or a
 * kit and backup from different nodes leave this node exactly as it was. Then the node takes the
 * kit's identity, the backup's data and files, and this server's address.
 */
export async function restoreOnFreshNode(kit: unknown, passphrase: string, raw: string) {
  const keys = openKit(kit, passphrase);
  const { bundle, data } = openBundle(raw, keys);
  await ctx.store.restore({ ...data, backups: [], challenges: [] });
  await markRestored();
  await saveKeystore(ctx.store, { signing: keys.signing, masterKey: keys.masterKey });
  ctx.keys = { signing: keys.signing, masterKey: keys.masterKey };
  const files = await putBundleFiles(bundle);
  const moved = await reconcileHost(await getNode(), { hosting: true });
  return { ...files, nodeId: keys.nodeId, moved };
}

/** Nightly at 03:00 server time. */
export function scheduleBackups(log: (m: string) => void) {
  const tick = async () => {
    try {
      const n = await getNode();
      if (!n.claimed) return;
      const d = new Date();
      const last = n.lastBackupAt ? new Date(n.lastBackupAt) : null;
      const doneToday = last && last.toDateString() === d.toDateString() && last.getHours() >= 3;
      if (d.getHours() === 3 && !doneToday) {
        const b = await createBackup('scheduled');
        await audit({ actor: systemActor, action: 'backup.create', resource: `backups/${b._id}`, text: `Nightly backup completed · ${b.documents} documents`, tone: 'system' });
        log(`Nightly backup ${b._id} (${b.documents} documents)`);
        if (await sendOffsite(b)) log(`Sealed copy of ${b._id} sent off-site`);
      }
    } catch (e) {
      log(`Backup failed: ${(e as Error).message}`);
    }
  };
  return setInterval(tick, 10 * 60_000);
}
