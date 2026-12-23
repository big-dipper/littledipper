import { resolveTxt } from 'node:dns/promises';
import type { FastifyInstance } from 'fastify';
import { config, VERSION } from '../config.js';
import { ctx } from '../ctx.js';
import { fingerprint, encryptWithPassphrase, decrypt, isEncrypted } from '../crypto.js';
import { audit, ownerActor, systemActor } from '../audit.js';
import { bad, COOKIE, cookieOpts, HttpError, issueKey, rateLimit, requireOwner, requireSession, requireSetup, startSession, deviceLabel, type ApiKeyDoc } from '../auth.js';
import { canonicalUrl, checkClaimToken, descriptor, displayAddr, getNode, issueClaimLink, type NodeDoc } from '../node.js';
import { offsiteStatus, sendOffsite, setOffsite } from '../offsite.js';
import { emailStatus } from '../emailIn.js';
import { billingPortalLink, checkoutLink, confirmCheckout, dismissNotice, planSummary, refreshPlan } from '../billing.js';
import { backupBundle, createBackup, deviceCopyStatus, listBackups, markDeviceCopy, recoveryKitStatus, restoreBackup, restoreOnFreshNode, RestoreError } from '../backups.js';
import { publicName } from '../profile.js';
import { DEMO } from '../demo.js';
import { BUILT_IN_DOMAINS } from '../domains/catalog.js';
import { buildRecord, recordVersion } from '../domains/records.js';
import { runMigrations } from '../migrate.js';
import { getOwner, getPendingOwner, type OwnerDoc } from '../owner.js';
import { connectPolicy, now, sendSigned, type LinkDoc, type PublicProfileDoc } from '../federation.js';
import { COLLECTIONS } from '../store/index.js';
import { plainData } from '../domains/records.js';
import type { RecordDoc } from '../domains/types.js';

let updateCache: { at: number; latest: { version: string; notes: string } | null } = { at: 0, latest: null };
async function latestRelease() {
  if (!config.updateFeedUrl) return null;
  if (Date.now() - updateCache.at < 3600_000) return updateCache.latest;
  try {
    const r = await fetch(config.updateFeedUrl, { signal: AbortSignal.timeout(5000) });
    const j = (await r.json()) as { version: string; notes?: string };
    updateCache = { at: Date.now(), latest: { version: j.version, notes: j.notes || '' } };
  } catch {
    updateCache = { at: Date.now(), latest: null };
  }
  return updateCache.latest;
}
const newer = (a: string, b: string) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

export async function updateInfo() {
  const latest = await latestRelease();
  return { current: VERSION, latest: latest?.version || VERSION, available: !!latest && newer(latest.version, VERSION), notes: latest?.notes || '', canSelfUpdate: !!config.deployHookUrl };
}

function domainRecords(n: NodeDoc) {
  if (!n.addresses.domain) return [];
  const host = displayAddr(n.addresses.host);
  return [
    { type: 'ALIAS', name: '@', value: host },
    { type: 'CNAME', name: 'www', value: host },
    { type: 'TXT', name: '_little-dipper', value: `ld-verify=${n._id}` },
  ];
}

export async function publicProfileDoc() {
  return ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
}

/** Tell every connection (people and businesses) where we live now. Tokens stay valid. */
export async function announceAddress(log?: (m: string) => void) {
  const n = await getNode();
  const addr = canonicalUrl(n);
  const links = await ctx.store.find<LinkDoc>('nodeLinks', { status: 'active' });
  const notified: string[] = [];
  for (const l of links) {
    try {
      await sendSigned(l.peerUrl, '/peer/address-change', { type: 'address.change', nodeId: n._id, newAddress: addr });
      notified.push(displayAddr(l.peerUrl));
    } catch (e) {
      log?.(`address-change to ${l.peerUrl} failed: ${(e as Error).message}`);
    }
  }
  return { newAddress: addr, notified };
}

/** Assistants connected before the last restore that haven't been back since: one tap each, with your choices kept. */
async function toReconnect(n: NodeDoc) {
  if (!n.restoredAt || Date.now() - Date.parse(n.restoredAt) > 30 * 86400_000) return [];
  const keys = await ctx.store.find<ApiKeyDoc>('apiKeys', { kind: 'app' });
  return keys
    .filter((k) => k.oauth && k.contactId && !k.revokedAt && (!k.lastUsedAt || k.lastUsedAt < n.restoredAt!))
    .map((k) => ({ party: k.contactId!, name: k.name }));
}

/** Connections the node ended for safety this week (a sign-in token reused after it was swapped), not yet reconnected. */
async function endedForSafety() {
  const out = [];
  for (const e of await ctx.store.find<{ _id: string; at: string; resource: string }>('audit', { action: 'oauth.reuse' })) {
    if (Date.now() - Date.parse(e.at) > 7 * 86400_000) continue;
    const k = await ctx.store.get<ApiKeyDoc>('apiKeys', e.resource.replace('apiKeys/', ''));
    if (!k?.contactId) continue;
    const newer = (await ctx.store.find<ApiKeyDoc>('apiKeys', { kind: 'app', contactId: k.contactId })).some((x) => !x.revokedAt && x.createdAt > e.at);
    if (!newer) out.push({ party: k.contactId, name: k.name, at: e.at });
  }
  return out;
}

async function nodeOut() {
  const n = await getNode();
  const counts = await Promise.all(COLLECTIONS.filter((c) => c !== 'challenges').map((c) => ctx.store.count(c)));
  const docs = counts.reduce((a, b) => a + b, 0);
  return {
    id: n._id,
    signingKey: fingerprint(n.signingKey.publicKey),
    address: canonicalUrl(n),
    addresses: { host: n.addresses.host, domain: n.addresses.domain, domainStatus: n.addresses.domainStatus, records: domainRecords(n) },
    addressHistory: n.addressHistory,
    version: n.version,
    update: await updateInfo(),
    hosting: { provider: n.hosting.provider, label: config.hosting.label, region: n.hosting.region, store: 'SQLite', documents: docs },
    lastBackupAt: n.lastBackupAt || null,
    // The shared demo can't save either (see demo.ts), so it never asks.
    deviceBackup: DEMO ? { ...deviceCopyStatus(n), due: false } : deviceCopyStatus(n),
    recoveryKit: DEMO ? { ...recoveryKitStatus(n), due: false } : recoveryKitStatus(n),
    offsite: offsiteStatus(n),
    email: DEMO ? { available: false as const } : await emailStatus(n),
    billing: DEMO ? { available: false as const } : planSummary(n),
    reconnect: await toReconnect(n),
    endedForSafety: await endedForSafety(),
    publicViewsToday: n.publicViews?.day === new Date().toISOString().slice(0, 10) ? n.publicViews.count : 0,
    claimedAt: n.claimedAt,
    /** The shared, hourly-refilled demo (never a real node): the app says so and keeps changes it can't save on this device. */
    ...(DEMO ? { demo: true } : {}),
  };
}

export default async function nodeRoutes(app: FastifyInstance) {
  app.get('/.well-known/little-dipper', async (req, reply) => {
    // Public already, so any site may read it: Big Dipper's setup page checks a new node from the browser.
    // Only this descriptor; the API stays same-origin.
    reply.header('access-control-allow-origin', '*');
    const n = await getNode();
    const pp = await publicProfileDoc();
    return descriptor(n, n.claimed ? (await publicName(pp ?? null)) || null : null, connectPolicy(pp));
  });

  app.get('/api/node/status', async () => {
    const n = await getNode();
    const docs = await ctx.store.count('records');
    return {
      claimed: n.claimed, version: n.version, address: canonicalUrl(n),
      hosting: { label: config.hosting.label, region: n.hosting.region },
      storage: docs ? 'In use' : 'Ready and empty',
      claimHint: n.claimed ? null : 'Open the claim link from your installer or run `little-dipper claim-link`',
      ...(DEMO ? { demo: true } : {}),
    };
  });

  // ── claim & setup ─────────────────────────────────────────────────────
  app.post('/api/node/claim', async (req, reply) => {
    rateLimit(req, 'claim', 20, 15 * 60_000);
    const { token } = (req.body || {}) as { token?: string };
    const raw = String(token || '').trim();
    const t = raw.includes('token=') ? new URL(raw, 'http://x').searchParams.get('token') || '' : raw;
    const n = t ? await checkClaimToken(t) : null;
    if (!n) throw new HttpError(401, 'invalid_or_expired_token', "That link isn't valid for this Little Dipper, or it has expired.");
    if (n.claimed && n.claimMode !== 'transfer') throw new HttpError(409, 'already_claimed');
    // Drop any half-finished setup.
    await ctx.store.removeMany('owners', { pending: true });
    await ctx.store.removeMany('apiKeys', { kind: 'setup' });
    const { secret } = await issueKey({ kind: 'setup', name: 'Setup session', scopes: ['setup'], ttlSec: 3600 });
    reply.setCookie(COOKIE.setup, secret, cookieOpts(3600));
    return { setupSession: true, mode: n.claimMode || 'claim', expiresIn: 3600, address: canonicalUrl(n) };
  });

  /**
   * Restore instead of claim: a fresh node becomes the owner's old one, from their recovery kit,
   * its passphrase and a .ldbackup file. Same gate as claiming (the claim link). Every check runs
   * before anything is written; afterwards the owner is signed in and connections are told the
   * new address. Backups carry document files, so this route takes large bodies.
   */
  app.post('/api/node/claim/restore', { bodyLimit: 512 * 1024 * 1024 }, async (req, reply) => {
    rateLimit(req, 'claim-restore', 20, 15 * 60_000);
    const b = (req.body || {}) as { token?: string; kit?: unknown; passphrase?: string; backup?: string };
    const raw = String(b.token || '').trim();
    const t = raw.includes('token=') ? new URL(raw, 'http://x').searchParams.get('token') || '' : raw;
    const n = t ? await checkClaimToken(t) : null;
    if (!n) throw new HttpError(401, 'invalid_or_expired_token', "That link isn't valid for this Little Dipper, or it has expired.");
    if (n.claimed) throw new HttpError(409, 'already_claimed', 'This Little Dipper is already in use. Restore onto a fresh one.');
    if (!b.kit || !b.passphrase || typeof b.backup !== 'string') throw bad('restore_incomplete', 'Add your recovery kit, its passphrase and a backup file');
    let r: Awaited<ReturnType<typeof restoreOnFreshNode>>;
    try {
      r = await restoreOnFreshNode(b.kit, b.passphrase, b.backup);
    } catch (e) {
      if (e instanceof RestoreError) throw bad(e.code, e.message);
      throw e;
    }
    await runMigrations(); // a backup from an older release comes back in today's shape
    await createBackup('manual'); // the new server starts out with a backup of its own
    await startSession(reply, deviceLabel(req));
    const owner = await getOwner();
    const when = new Date(r.at).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
    await audit({ actor: ownerActor(owner?._id ?? 'owner'), action: 'node.restore', resource: 'nodes', text: `You restored this Little Dipper from your backup of ${when}${r.files ? `, including ${r.files} document ${r.files === 1 ? 'file' : 'files'}` : ''}`, tone: 'owner' });
    // Tell connections where the node lives now; they reconnect without new invites.
    if (r.moved) announceAddress((m) => req.log.warn(m)).catch(() => {});
    return { restored: true, nodeId: r.nodeId, at: r.at, documents: r.documents, files: r.files, address: canonicalUrl(await getNode()), movedFrom: r.moved };
  });

  app.post('/api/node/claim/complete', async (req, reply) => {
    const setupKey = await requireSetup(req);
    const pending = await getPendingOwner();
    if (!pending) throw bad('owner_missing', 'Add your name first');
    if (!pending.passkeys.length) throw bad('passkey_missing', 'Create a passkey first');
    if (!pending.recoveryCodeHashes.length) throw bad('codes_missing', 'Generate recovery codes first');
    const n = await getNode();
    const transfer = n.claimed;
    if (transfer) {
      // Ownership transfer: the previous owner's credentials and sessions go away. Data stays.
      for (const o of await ctx.store.find<OwnerDoc>('owners', { pending: { $ne: true } })) await ctx.store.remove('owners', o._id);
      await ctx.store.removeMany('apiKeys', { kind: 'session' });
    }
    await ctx.store.update('owners', pending._id, { pending: undefined, setup: undefined });
    await ctx.store.update('nodes', n._id, { claimed: true, ownerId: pending._id, claimTokenHash: null, claimTokenExpiresAt: null, claimMode: undefined, claimedAt: now() });
    await ctx.store.update('apiKeys', setupKey._id, { revokedAt: now() });
    reply.clearCookie(COOKIE.setup, { path: '/' });
    if (!transfer) {
      // The name they typed during setup becomes their first entry: the name they go by.
      const by = { type: 'owner' as const, id: pending._id };
      const domain = (id: string) => BUILT_IN_DOMAINS.find((d) => d.id === id)!;
      for (const [id, data] of [['names', { kind: 'preferred', full: pending.setup!.name }]] as const) {
        const rec = await buildRecord(domain(id), { data }, null, by);
        await ctx.store.insert('records', rec);
        await recordVersion(rec, 'create', by);
      }
      await runMigrations();
      if (!(await publicProfileDoc())) {
        await ctx.store.insert<PublicProfileDoc>('publicProfile', { _id: 'public', nameId: null, headline: '', avatarFileId: null, fieldKeys: ['preferred_name'], connectRequests: 'anyone' });
      }
    }
    await startSession(reply, deviceLabel(req));
    await audit({ actor: systemActor, action: 'node.claim', resource: `nodes/${n._id}`, text: transfer ? `Ownership transferred to ${pending.setup?.name ?? 'a new owner'}` : `${pending.setup?.name ?? 'The owner'} claimed this Little Dipper`, tone: 'system' });
    return { claimed: true, address: canonicalUrl(n), nodeId: n._id };
  });

  // ── owner-facing node settings ───────────────────────────────────────
  app.get('/api/node', async (req) => {
    await requireOwner(req, 'owner:read');
    return nodeOut();
  });

  app.patch('/api/node', async (req) => {
    const p = await requireSession(req);
    const body = (req.body || {}) as { domain?: string | null };
    const n = await getNode();
    if (body.domain !== undefined) {
      const wasActive = n.addresses.domainStatus === 'active';
      if (body.domain === null || body.domain === '') {
        await ctx.store.update('nodes', n._id, {
          addresses: { ...n.addresses, domain: null, domainStatus: 'none' },
          addressHistory: wasActive ? [...n.addressHistory.map((h) => (h.to ? h : { ...h, to: now() })), { address: n.addresses.host, from: now(), to: null }] : n.addressHistory,
        });
        if (wasActive) await announceAddress(req.log.warn.bind(req.log));
        await audit({ actor: ownerActor(p.key._id), action: 'node.domain.remove', resource: 'nodes', text: 'You removed your custom domain', tone: 'owner' });
      } else {
        const d = String(body.domain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) throw bad('bad_domain', 'Enter a domain like yourname.com');
        await ctx.store.update('nodes', n._id, { addresses: { ...n.addresses, domain: d, domainStatus: 'pending' } });
        await audit({ actor: ownerActor(p.key._id), action: 'node.domain.add', resource: 'nodes', text: `You started connecting ${d}`, tone: 'owner' });
      }
    }
    return nodeOut();
  });

  app.post('/api/node/domain/check', async (req) => {
    const p = await requireSession(req);
    const n = await getNode();
    const d = n.addresses.domain;
    if (!d) throw bad('no_domain');
    const checks = { txt: false, reachable: false };
    try {
      const recs = (await resolveTxt(`_little-dipper.${d}`)).map((r) => r.join(''));
      checks.txt = recs.includes(`ld-verify=${n._id}`);
    } catch { /* not yet */ }
    try {
      const r = await fetch(`https://${d}/.well-known/little-dipper`, { signal: AbortSignal.timeout(6000) });
      checks.reachable = r.ok && ((await r.json()) as { nodeId?: string }).nodeId === n._id;
    } catch { /* not yet */ }
    if (checks.txt && checks.reachable && n.addresses.domainStatus !== 'active') {
      await ctx.store.update('nodes', n._id, {
        addresses: { ...n.addresses, domainStatus: 'active' },
        addressHistory: [...n.addressHistory.map((h) => (h.to ? h : { ...h, to: now() })), { address: `https://${d}`, from: now(), to: null }],
      });
      const res = await announceAddress(req.log.warn.bind(req.log));
      await audit({ actor: ownerActor(p.key._id), action: 'node.address', resource: 'nodes', text: `${d} connected · ${res.notified.length} connection${res.notified.length === 1 ? '' : 's'} told automatically`, tone: 'owner' });
    }
    return { ...checks, node: await nodeOut() };
  });

  app.post('/api/node/address-change/announce', async (req) => {
    await requireSession(req);
    return announceAddress(req.log.warn.bind(req.log));
  });

  app.post('/api/node/update', async (req) => {
    const p = await requireSession(req);
    const u = await updateInfo();
    if (!u.available) return { status: 'up_to_date', version: u.current };
    if (!config.deployHookUrl) throw new HttpError(501, 'host_managed', 'Updates for this install are managed by your host. Pull the new image or redeploy.');
    const pre = await createBackup('pre-update');
    const r = await fetch(config.deployHookUrl, { method: 'POST' });
    if (!r.ok) throw new HttpError(502, 'deploy_failed', 'Your host rejected the update request.');
    await audit({ actor: ownerActor(p.key._id), action: 'node.update', resource: 'nodes', text: `Update to ${u.latest} started`, tone: 'owner' });
    return { from: u.current, to: u.latest, preBackup: pre._id, status: 'deploying' };
  });

  // ── backups, export, recovery kit ─────────────────────────────────────
  app.get('/api/node/backups', async (req) => {
    await requireOwner(req, 'owner:read');
    return { items: await listBackups(), schedule: 'Nightly at 03:00 · encrypted with your owner key · kept 30 days', destination: `${config.dataDir}/backups`, deviceBackup: deviceCopyStatus(await getNode()), offsite: offsiteStatus(await getNode()) };
  });

  // ── paying for hosting (nodes Big Dipper hosts) ─────────────────────────
  const ownerSession = async (req: import('fastify').FastifyRequest) => {
    const p = await requireSession(req);
    if (!p.isSession) throw bad('session_required');
    if (!planSummary(await getNode()).available) throw new HttpError(409, 'not_hosted', 'Billing is for Little Dippers that Big Dipper hosts.');
    return p;
  };
  /** The plan, fresh from Big Dipper. */
  app.get('/api/node/billing', async (req) => {
    await ownerSession(req);
    await refreshPlan().catch((e: { code?: string }) => { if (e.code !== 'billing_off') throw e; });
    return planSummary(await getNode());
  });
  /** A link to Stripe's checkout page, to add a card. */
  app.post('/api/node/billing/checkout', async (req) => {
    await ownerSession(req);
    return checkoutLink(((req.body || {}) as { embedded?: unknown }).embedded === true);
  });
  /** Back from checkout: Big Dipper says which subscription it made; then the plan is looked up again. */
  app.post('/api/node/billing/confirm', async (req) => {
    const p = await ownerSession(req);
    const { session } = (req.body || {}) as { session?: string };
    const plan = await confirmCheckout(String(session || ''));
    if (plan.card) await audit({ actor: ownerActor(p.key._id), action: 'billing.card', resource: 'nodes', text: 'You added a card for hosting, on Stripe’s secure page', tone: 'owner' });
    return planSummary(await getNode());
  });
  /** The owner has read Big Dipper's notice (a price or terms change, say): Home stops showing it. */
  app.post('/api/node/billing/notice', async (req) => {
    await ownerSession(req);
    const { id } = (req.body || {}) as { id?: unknown };
    if (typeof id !== 'string' || !id) throw bad('invalid_value', 'Say which notice');
    return dismissNotice(id);
  });
  /** A link to Stripe's billing page: change the card, see invoices, cancel. */
  app.post('/api/node/billing/portal', async (req) => {
    await ownerSession(req);
    return billingPortalLink();
  });

  /** The owner's switch for sealed copies at a second company. Turning it off can delete the copies already there. */
  app.put('/api/node/backups/offsite', async (req) => {
    const p = await requireSession(req);
    if (!p.isSession) throw bad('session_required');
    const b = (req.body || {}) as { enabled?: unknown; deleteExisting?: unknown };
    if (typeof b.enabled !== 'boolean') throw bad('invalid_value', 'Say whether sealed copies are on or off');
    const out = await setOffsite(b.enabled, b.deleteExisting === true, p.key._id).catch((e: Error & { code?: string }) => {
      if (e.code === 'not_hosted') throw new HttpError(409, 'not_hosted', 'Sealed copies at a second company are for Little Dippers that Big Dipper hosts.');
      throw e;
    });
    // Turned back on: send the newest backup now rather than waiting for tonight.
    if (b.enabled) { const [latest] = await listBackups(); if (latest?.available) void sendOffsite(latest); }
    return out;
  });

  /** One backup as a single .ldbackup file for the owner's device. ?via=folder when the app saved it to their chosen folder. */
  app.get('/api/node/backups/:id/download', async (req, reply) => {
    const p = await requireSession(req);
    const { id } = req.params as { id: string };
    const via = (req.query as { via?: string }).via === 'folder' ? 'folder' : 'download';
    const { bundle, filename } = await backupBundle(id).catch(() => { throw new HttpError(404, 'backup_not_found', 'That backup is no longer on this node'); });
    await markDeviceCopy(via);
    if (via === 'download') await audit({ actor: ownerActor(p.key._id), action: 'backup.download', resource: `backups/${id}`, text: 'You saved a backup to your device', tone: 'owner' });
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${filename}"`);
    return bundle;
  });

  app.post('/api/node/backups', async (req, reply) => {
    const p = await requireSession(req);
    const b = await createBackup('manual');
    await audit({ actor: ownerActor(p.key._id), action: 'backup.create', resource: `backups/${b._id}`, text: `Backup completed · ${b.documents} documents`, tone: 'system' });
    void sendOffsite(b); // in the background: the owner needn't wait for the upload
    reply.code(201);
    return b;
  });

  app.post('/api/node/backups/:id/restore', async (req) => {
    const p = await requireSession(req);
    const { id } = req.params as { id: string };
    await restoreBackup(id);
    await runMigrations(); // a backup from an older version comes back in today's shape
    await audit({ actor: ownerActor(p.key._id), action: 'backup.restore', resource: `backups/${id}`, text: 'You restored a backup', tone: 'owner' });
    return { restored: true };
  });

  app.get('/api/export', async (req, reply) => {
    const p = await requireOwner(req, 'export');
    const dump = await ctx.store.dump();
    const lines: string[] = [];
    for (const [coll, docs] of Object.entries(dump)) {
      if (coll === 'challenges') continue;
      for (const d of docs) {
        if (coll === 'nodes' && d._id === '__keystore') continue;
        if (coll === 'apiKeys') continue; // credential hashes stay home
        const out = { ...d };
        // Owner export: Secret values are decrypted so the file is usable on its own.
        if ((coll === 'records' || coll === 'recordVersions') && out.data) out.data = plainData(out as RecordDoc);
        if (coll === 'owners') { delete out.passwordHash; delete out.totp; delete out.recoveryCodeHashes; }
        if (coll === 'messages' && isEncrypted(out.body)) out.body = JSON.parse(decrypt(ctx.keys.masterKey, out.body));
        if (coll === 'documents' && isEncrypted(out.text)) out.text = decrypt(ctx.keys.masterKey, out.text);
        if (coll === 'shares' || coll === 'copies') delete out.tokenHash;
        if (coll === 'copies' && isEncrypted(out.snapshotEnc)) { out.snapshot = JSON.parse(decrypt(ctx.keys.masterKey, out.snapshotEnc)); delete out.snapshotEnc; }
        lines.push(JSON.stringify({ collection: coll, ...out }));
      }
    }
    await audit({ actor: ownerActor(p.key._id), action: 'export', resource: '*', text: `Everything exported · ${lines.length} documents`, tone: 'owner' });
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="little-dipper-export-${new Date().toISOString().slice(0, 10)}.jsonl"`);
    return lines.join('\n') + '\n';
  });

  app.post('/api/node/recovery-kit', async (req, reply) => {
    const p = await requireSession(req);
    const { passphrase } = (req.body || {}) as { passphrase?: string };
    if (!passphrase || passphrase.length < 10) throw bad('weak_passphrase', 'Use a passphrase of at least 10 characters');
    const n = await getNode();
    const secret = JSON.stringify({ nodeId: n._id, signing: ctx.keys.signing, masterKey: ctx.keys.masterKey, keyHistory: n.keyHistory });
    const kit = { format: 'ldkit', v: 1, nodeId: n._id, createdAt: now(), contains: ['node signing key', 'backup decryption key'], ...encryptWithPassphrase(passphrase, secret) };
    await audit({ actor: ownerActor(p.key._id), action: 'node.recovery-kit', resource: 'nodes', text: 'You downloaded your recovery kit', tone: 'owner' });
    await ctx.store.update('nodes', n._id, { recoveryKitSavedAt: now() });
    reply.header('content-disposition', `attachment; filename="little-dipper-${n._id}.ldkit"`);
    return kit;
  });

  // ── danger zone ──────────────────────────────────────────────────────
  app.post('/api/node/transfer', async (req) => {
    const p = await requireSession(req);
    const link = await issueClaimLink('transfer');
    await audit({ actor: ownerActor(p.key._id), action: 'node.transfer', resource: 'nodes', text: 'You created an ownership transfer link', tone: 'owner' });
    return link;
  });

  app.post('/api/node/reset', async (req, reply) => {
    await requireSession(req);
    const { confirm } = (req.body || {}) as { confirm?: string };
    if (confirm !== 'RESET') throw bad('confirm_required');
    await createBackup('pre-restore');
    for (const c of COLLECTIONS) if (!['nodes', 'backups'].includes(c)) await ctx.store.removeMany(c, {});
    const n = await getNode();
    await ctx.store.update('nodes', n._id, { claimed: false, ownerId: null, claimedAt: null });
    const { url } = await issueClaimLink();
    req.log.info(`Claim this node: ${url}`);
    console.log(`Claim this node: ${url}`);
    reply.clearCookie(COOKIE.session, { path: '/' });
    return { reset: true };
  });
}
