/**
 * Sealed copies at a second company, for nodes Big Dipper hosts (LD_HOSTED_BY=bigdipper).
 *
 * Nightly backups live on the same disk as everything else, so on hosted nodes each one is also sent somewhere else:
 * the node asks Big Dipper, over a signed request, for a one-time upload link into its own folder, and sends the
 * backup there exactly as it is: already encrypted with this node's key. The key never leaves the node except inside
 * the owner's recovery kit, so neither Big Dipper nor the storage company can open a copy. Copies expire after 30 days.
 *
 * On by default for hosted nodes; the owner can turn it off (and delete what's there) in Settings → Backups.
 * Self-hosted nodes don't see it at all.
 */
import { config } from './config.js';
import { ctx } from './ctx.js';
import { audit, ownerActor, systemActor } from './audit.js';
import { canonicalUrl, getNode, type NodeDoc } from './node.js';
import { backupBundle, type BackupDoc } from './backups.js';
import { lookupDescriptor, sendSigned, type Descriptor } from './federation.js';

/** Where the copies go, as owners see it. */
export const OFFSITE_PLACE = 'Cloudflare';
/** Missed nights before Home mentions it (the Backups page shows it after one). */
const HOME_AFTER_FAILURES = 3;
/** A device copy is asked for weekly; while sealed copies are going out fine, monthly is enough. */
export const DEVICE_COPY_DAYS_WITH_OFFSITE = 30;

export type OffsiteState = { enabled?: boolean; lastAt?: string | null; failures?: number; lastError?: string | null };

export const hostedByBigDipper = () => process.env.LD_HOSTED_BY === 'bigdipper' && !!config.bigDipperUrl;

export function offsiteStatus(n: Pick<NodeDoc, 'offsite'>) {
  if (!hostedByBigDipper()) return { available: false as const };
  const o = n.offsite ?? {};
  const enabled = o.enabled !== false;
  const failures = o.failures ?? 0;
  return {
    available: true as const, enabled, place: OFFSITE_PLACE, lastAt: o.lastAt ?? null, failures,
    /** Sent within the last three days, and not failing. */
    healthy: enabled && failures === 0 && !!o.lastAt && Date.now() - Date.parse(o.lastAt) < 3 * 86400_000,
    homeAlert: enabled && failures >= HOME_AFTER_FAILURES,
  };
}

let bd: { d: Descriptor; at: number } | null = null;
export async function bigDipperDescriptor() {
  if (!bd || Date.now() - bd.at > 3600_000) bd = { d: await lookupDescriptor(config.bigDipperUrl), at: Date.now() };
  return bd.d;
}

/** A signed call to one of Big Dipper's capabilities (backups, billing). */
export async function callBigDipper<R>(capability: string, data: Record<string, unknown>): Promise<R> {
  const n = await getNode();
  const d = await bigDipperDescriptor();
  const out = await sendSigned<object, { result?: R }>(config.bigDipperUrl, `/peer/services/${capability}`, {
    type: 'service.call', to: d.nodeId, capability, address: canonicalUrl(n), data,
  }, d.signingKey);
  return (out.result ?? {}) as R;
}

async function setState(patch: OffsiteState) {
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { offsite: { ...(n.offsite ?? {}), ...patch } });
}

/** Send one backup. Never throws: a failure is counted, and the Backups page (then Home) says so. */
export async function sendOffsite(b: BackupDoc): Promise<boolean> {
  const n = await getNode();
  if (!offsiteStatus(n).enabled) return false;
  try {
    const { bundle } = await backupBundle(b._id);
    const body = JSON.stringify(bundle);
    const { url } = await callBigDipper<{ url?: string }>('backup.upload', { backupId: b._id, at: b.at, size: Buffer.byteLength(body) });
    if (!url) throw new Error('Big Dipper gave no upload link');
    const r = await fetch(url, { method: 'PUT', body, headers: { 'content-type': 'application/octet-stream' }, signal: AbortSignal.timeout(15 * 60_000) });
    if (!r.ok) throw new Error(`the storage answered ${r.status}`);
    const at = new Date().toISOString();
    await ctx.store.update('backups', b._id, { offsiteAt: at });
    const was = n.offsite?.failures ?? 0;
    await setState({ lastAt: at, failures: 0, lastError: null });
    if (was > 0) await audit({ actor: systemActor, action: 'backup.offsite', resource: `backups/${b._id}`, text: `Sealed copies are reaching ${OFFSITE_PLACE} again`, tone: 'system' });
    return true;
  } catch (e) {
    const failures = (n.offsite?.failures ?? 0) + 1;
    await setState({ failures, lastError: (e as Error).message.slice(0, 300) });
    // Once when it starts failing, not every night.
    if (failures === 1) await audit({ actor: systemActor, action: 'backup.offsite_failed', resource: `backups/${b._id}`, text: `Couldn’t send the sealed copy to ${OFFSITE_PLACE}. It will try again with the next backup.`, tone: 'system' });
    return false;
  }
}

/** The owner's switch. Turning off can also delete the copies already there. */
export async function setOffsite(enabled: boolean, deleteExisting: boolean, keyId: string) {
  const n = await getNode();
  if (!hostedByBigDipper()) throw Object.assign(new Error('Only for nodes Big Dipper hosts'), { code: 'not_hosted' });
  let deleted: number | null = null;
  if (!enabled && deleteExisting) deleted = Number((await callBigDipper<{ deleted?: number }>('backup.delete', {})).deleted ?? 0);
  await setState({ enabled, ...(enabled ? {} : { failures: 0, lastError: null }) });
  const text = enabled
    ? `You turned on sealed copies at ${OFFSITE_PLACE}`
    : `You turned off sealed copies at ${OFFSITE_PLACE}${deleted !== null ? ` and deleted ${deleted === 1 ? 'the 1 copy' : `the ${deleted} copies`} there` : '. The ones there expire within 30 days'}`;
  await audit({ actor: ownerActor(keyId), action: 'backup.offsite_setting', resource: `nodes/${n._id}`, text, tone: 'owner' });
  return { ...offsiteStatus(await getNode()), deleted };
}
