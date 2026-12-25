/**
 * Verify my identity (Big Dipper's verify.ts): Big Dipper checks the owner once, through its ID checking service,
 * and signs a statement of what it found. This node keeps that statement and the values behind each fact; the owner
 * chooses what anyone sees, one fact at a time ("over 21" without a name).
 *
 * The ID photos and selfie go only to the checking service's own page, never through this node or Big Dipper.
 * The statement is separate from the profile: editing the profile never changes it, and the checkmark only ever sits
 * next to facts from the statement.
 */
import { ctx } from './ctx.js';
import { canonicalUrl, getNode } from './node.js';
import { verify } from './crypto.js';
import { audit, ownerActor, systemActor } from './audit.js';
import { bigDipperDescriptor, callBigDipper, hostedByBigDipper } from './offsite.js';

export type IdentityStatement = {
  type: 'bigdipper.identity'; version: 1; id: string; issuer: string; issuerAddress: string; subject: string;
  issuedAt: string; renewalDue: string; checked: { by: string; what: string[] }; facts: Record<string, string>; status: string;
};
export type Disclosures = Record<string, { salt: string; value: unknown }>;
/** What Big Dipper says about this node's checks. */
type Remote = {
  state: 'none' | 'checking' | 'verified' | 'declined' | 'review' | 'abandoned' | 'duplicate' | 'failed';
  reason: string | null; checkedAt: string | null; statementId: string | null; issuedAt: string | null; renewalDue: string | null;
  canStart: boolean; retryLeft: boolean; eligible?: boolean; notEligible?: string | null; pending?: { statement: IdentityStatement; signature: string; disclosures: Disclosures };
};
export type VerificationState = {
  statement?: IdentityStatement | null; signature?: string | null; disclosures?: Disclosures | null;
  remote?: Omit<Remote, 'pending'> | null; checkedAt?: string | null; startedAt?: string | null; unavailable?: string | null;
};

/** The facts, in the order shown, with plain labels. */
export const FACT_LABELS: Record<string, string> = {
  person: 'A real person', legalName: 'Legal name', birthDate: 'Date of birth', over18: 'Over 18', over21: 'Over 21', documentCountry: 'ID issued by',
};

const save = async (patch: Partial<VerificationState>) => {
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { verification: { ...(n.verification ?? {}), ...patch } });
};

/** Ask Big Dipper where things stand, and collect a new statement if one is waiting. */
export async function refreshVerification() {
  if (!hostedByBigDipper()) return;
  let r: Remote;
  try {
    r = await callBigDipper<Remote>('verify.status', {});
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'verify_off') { await save({ unavailable: 'off', checkedAt: new Date().toISOString() }); return; }
    throw e;
  }
  const { pending, ...remote } = r;
  if (pending) {
    const n = await getNode();
    const bd = await bigDipperDescriptor();
    const s = pending.statement;
    // Only keep what Big Dipper really signed, about this node.
    if (s.issuer === bd.nodeId && s.subject === n._id && verify(bd.signingKey, s, pending.signature)) {
      await save({ statement: s, signature: pending.signature, disclosures: pending.disclosures });
      await callBigDipper('verify.collected', { id: s.id });
      await audit({ actor: systemActor, action: 'identity.verified', resource: `nodes/${n._id}`, text: 'Big Dipper verified your identity. Your Little Dipper keeps the signed statement.', tone: 'system', meta: { statement: s.id, renewalDue: s.renewalDue } }).catch(() => {});
    }
  }
  await save({ remote, unavailable: null, checkedAt: new Date().toISOString() });
}

/** Start a check: Big Dipper makes a session and gives back the checking service's page. */
export async function startVerification(sameDevice: boolean): Promise<{ url: string }> {
  // On one device, the checking service sends them back here; from a scanned code, the phone says "go back".
  const returnTo = sameDevice ? `${canonicalUrl(await getNode())}/admin/settings/hosting?verify=back` : null;
  const r = await callBigDipper<{ url: string }>('verify.start', { returnTo });
  await save({ startedAt: new Date().toISOString(), remote: { ...((await getNode()).verification?.remote ?? emptyRemote()), state: 'checking', reason: null } });
  return r;
}

/** Remove it: the statement is withdrawn at Big Dipper and forgotten here. */
export async function removeVerification(keyId: string) {
  await callBigDipper('verify.remove', {});
  await save({ statement: null, signature: null, disclosures: null, remote: null });
  await refreshVerification().catch(() => {});
  await audit({ actor: ownerActor(keyId), action: 'identity.removed', resource: `nodes/${(await getNode())._id}`, text: 'You removed your identity verification. Big Dipper now shows it as withdrawn.', tone: 'owner' }).catch(() => {});
}

const emptyRemote = (): Omit<Remote, 'pending'> => ({ state: 'none', reason: null, checkedAt: null, statementId: null, issuedAt: null, renewalDue: null, canStart: true, retryLeft: true });

/** What Settings shows. Refreshes from Big Dipper when a check is under way, or twice a day. */
export async function verificationStatus() {
  if (!hostedByBigDipper()) return { available: false as const, why: 'not_hosted' };
  let n = await getNode();
  const v = n.verification ?? {};
  const checking = v.remote?.state === 'checking' || v.remote?.state === 'review';
  const stale = !v.checkedAt || Date.now() - Date.parse(v.checkedAt) > (checking ? 4000 : 12 * 3600_000);
  if (stale) { await refreshVerification().catch(() => {}); n = await getNode(); }
  const cur = n.verification ?? {};
  if (cur.unavailable === 'off') return { available: false as const, why: 'off' };
  const s = cur.statement ?? null;
  return {
    available: true as const,
    // Big Dipper decides (owner, Dec 23: hosted owners can verify once their plan has started, not during the trial).
    planStarted: cur.remote?.eligible ?? false,
    remote: cur.remote ?? emptyRemote(),
    statement: s ? {
      id: s.id, issuedAt: s.issuedAt, renewalDue: s.renewalDue, checkedBy: s.checked.by, status: s.status,
      renewalOverdue: Date.parse(s.renewalDue) < Date.now(),
      facts: Object.keys(FACT_LABELS).filter((f) => cur.disclosures?.[f]).map((f) => ({ key: f, label: FACT_LABELS[f], value: cur.disclosures![f].value })),
    } : null,
  };
}
