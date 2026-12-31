/**
 * Verify my identity (Big Dipper's verify.ts): Big Dipper checks the owner once, through its ID checking service,
 * and signs a statement of what it found. This node keeps that statement and the values behind each fact; the owner
 * chooses what anyone sees, one fact at a time ("over 21" without a name).
 *
 * The ID photos and selfie go only to the checking service's own page, never through this node or Big Dipper.
 * The statement is separate from the profile: editing the profile never changes it. But the checkmark only shows
 * while the profile matches the ID (owner, Dec 26: "this profile matches a government ID", and it fails if they
 * change the profile later): the legal name, the date of birth and the name on the public page.
 *
 * For any node connected to Big Dipper, hosted or not (owner, Dec 27). Hosted nodes have it included; others pay per
 * check on Stripe's own page first. Big Dipper decides which, and the price.
 */
import { ctx } from './ctx.js';
import { canonicalUrl, getNode } from './node.js';
import { verify } from './crypto.js';
import { audit, ownerActor, systemActor } from './audit.js';
import { bad } from './auth.js';
import { config } from './config.js';
import { bigDipperDescriptor, callBigDipper, hostedByBigDipper } from './offsite.js';
import type { LinkDoc } from './federation.js';
import { profileLines, publicName } from './profile.js';
import { countryName } from './countries.js';
import { plainData, recordsOf } from './domains/records.js';
import type { PublicProfileDoc } from './federation.js';

export type IdentityStatement = {
  type: 'bigdipper.identity'; version: 1; id: string; issuer: string; issuerAddress: string; subject: string;
  issuedAt: string; renewalDue: string; checked: { by: string; what: string[] }; facts: Record<string, string>; status: string;
};
export type Disclosures = Record<string, { salt: string; value: unknown }>;
/** What Big Dipper says about this node's checks. */
type Remote = {
  state: 'none' | 'checking' | 'verified' | 'declined' | 'review' | 'abandoned' | 'duplicate' | 'failed';
  reason: string | null; checkedAt: string | null; statementId: string | null; issuedAt: string | null; renewalDue: string | null;
  canStart: boolean; retryLeft: boolean; needsPayment?: boolean; plan?: 'included' | 'pay'; price?: string; eligible?: boolean; notEligible?: string | null; pending?: { statement: IdentityStatement; signature: string; disclosures: Disclosures };
};
export type VerificationState = {
  statement?: IdentityStatement | null; signature?: string | null; disclosures?: Disclosures | null;
  remote?: Omit<Remote, 'pending'> | null; checkedAt?: string | null; startedAt?: string | null; unavailable?: string | null;
};

/** The facts, in the order shown, with plain labels. */
export const FACT_LABELS: Record<string, string> = {
  person: 'A real person', legalName: 'Legal name', birthDate: 'Date of birth', over18: 'Over 18', over21: 'Over 21', documentCountry: 'ID issued by',
};

/**
 * Names compare the way people write them: capitals, accents, punctuation and spacing don't count, and a missing
 * middle name is fine ("Ana Lopez" matches "ANA MARÍA LÓPEZ"). Anything else is a mismatch, nicknames included.
 * The "Check it yourself" page applies the same rule in the visitor's browser.
 */
export const nameWords = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
export function namesMatch(profile: string, onId: string) {
  const p = nameWords(profile), d = nameWords(onId);
  if (!p.length || !d.length || p[0] !== d[0] || p.at(-1) !== d.at(-1)) return false;
  let i = 0;
  for (const w of d) if (w === p[i]) i++;
  return i === p.length;
}

export type MatchLine = { key: 'legalName' | 'birthDate' | 'publicName'; label: string; profile: string | null; onId: string; ok: boolean; fix: string };

/**
 * Does the profile still match the ID? Worked out every time, from the records, so changing the profile changes
 * the answer at once. Nothing missing counts as a match: no legal name in the profile means nothing was matched.
 */
export async function profileMatch(): Promise<{ ok: boolean; lines: MatchLine[] } | null> {
  const v = (await getNode()).verification;
  const d = v?.disclosures;
  if (!v?.statement || !d?.legalName || !d?.birthDate) return null;
  const idName = String(d.legalName.value ?? ''), idBirth = String(d.birthDate.value ?? '');
  const legal = (await profileLines()).find((l) => l.key === 'legal_name')?.value ?? null;
  const [b] = await recordsOf('birth');
  const born = b ? String(plainData(b).date ?? '') || null : null;
  const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
  const shown = (await publicName(pp ?? null)) || null;
  const lines: MatchLine[] = [
    { key: 'legalName', label: 'Legal name', profile: legal, onId: idName, ok: !!legal && namesMatch(legal, idName), fix: '/admin/life/names' },
    { key: 'birthDate', label: 'Date of birth', profile: born, onId: idBirth, ok: born === idBirth, fix: '/admin/life/birth' },
    { key: 'publicName', label: 'Name on your public page', profile: shown, onId: idName, ok: !!shown && namesMatch(shown, idName), fix: '/admin/public' },
  ];
  return { ok: lines.every((l) => l.ok), lines };
}

const save = async (patch: Partial<VerificationState>) => {
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { verification: { ...(n.verification ?? {}), ...patch } });
};

/** Where the card lives. */
export const VERIFY_PAGE = '/admin/settings/identity';

/** Big Dipper is one of the owner's contacts (or hosts this node): the only way verification is offered. */
export async function bigDipperConnected() {
  if (hostedByBigDipper()) return true;
  const url = config.bigDipperUrl;
  if (!url) return false;
  return (await ctx.store.find<LinkDoc>('nodeLinks', {})).some((l) => l.peerUrl.replace(/\/+$/, '') === url && l.status === 'active');
}

/** Ask Big Dipper where things stand, and collect a new statement if one is waiting. */
export async function refreshVerification() {
  if (!(await bigDipperConnected())) return;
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

/** What the ID will be matched against: the profile's current legal name and full birth date. */
export async function profileForCheck() {
  const legalName = (await profileLines()).find((l) => l.key === 'legal_name')?.value ?? '';
  const [b] = await recordsOf('birth');
  const birthDate = b ? String(plainData(b).date ?? '') : '';
  const missing = [...(nameWords(legalName).length ? [] : ['legal name']), ...(/^\d{4}-\d{2}-\d{2}$/.test(birthDate) ? [] : ['full date of birth'])];
  return { legalName, birthDate, missing };
}

/**
 * Start a check: Big Dipper makes a session and gives back the checking service's page. The profile's legal name and
 * birth date go with it: if the ID doesn't say the same, Big Dipper signs nothing (owner, Dec 26).
 */
export async function startVerification(sameDevice: boolean): Promise<{ url: string }> {
  const p = await profileForCheck();
  if (p.missing.length) throw bad('profile_needed', `Add your ${p.missing.join(' and ')} to your profile first: your ID has to match them.`);
  // On one device, the checking service sends them back here; from a scanned code, the phone says "go back".
  const returnTo = sameDevice ? `${canonicalUrl(await getNode())}${VERIFY_PAGE}?verify=back` : null;
  // The name they go by goes too: Big Dipper signs it as the one name an agent ID shows, if it matches the ID.
  const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
  const name = (await publicName(pp ?? null)) || null;
  const r = await callBigDipper<{ url: string }>('verify.start', { returnTo, expect: { legalName: p.legalName, birthDate: p.birthDate, ...(name ? { name } : {}) } });
  await save({ startedAt: new Date().toISOString(), remote: { ...((await getNode()).verification?.remote ?? emptyRemote()), state: 'checking', reason: null } });
  return r;
}

/** A node Big Dipper doesn't host pays for a check first, on Stripe's own page, then comes back here. */
export async function verificationCheckout() {
  return callBigDipper<{ url: string }>('verify.checkout', { returnUrl: `${canonicalUrl(await getNode())}${VERIFY_PAGE}` });
}

/** Back from Stripe: Big Dipper checks with Stripe itself, then we look again. */
export async function confirmVerificationPayment(sessionId: string) {
  const { paid } = await callBigDipper<{ paid: boolean }>('verify.confirm', { sessionId });
  await refreshVerification().catch(() => {});
  return paid;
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
  let n = await getNode();
  // Not connected: nothing to offer, unless they're already verified (they can still see and remove it).
  if (!n.verification?.statement && !(await bigDipperConnected())) return { available: false as const, why: config.bigDipperUrl ? 'not_connected' : 'off' };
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
      facts: Object.keys(FACT_LABELS).filter((f) => cur.disclosures?.[f]).map((f) => ({ key: f, label: FACT_LABELS[f], value: f === 'documentCountry' ? countryName(cur.disclosures![f].value) : cur.disclosures![f].value })),
    } : null,
    match: s ? await profileMatch() : null,
    // Before a check: what the profile still needs, since the ID is matched against it.
    profileNeeds: s ? [] : (await profileForCheck()).missing,
  };
}
