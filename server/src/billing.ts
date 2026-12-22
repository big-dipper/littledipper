/**
 * Paying for hosting, on nodes Big Dipper hosts (LD_HOSTED_BY=bigdipper). There's no Big Dipper account: this node
 * is the account. It asks Big Dipper, over signed calls, for its plan, for a link to Stripe's checkout page (to add
 * a card) and for a link to Stripe's billing page (change card, invoices, cancel). Card details only ever go to
 * Stripe's own pages; no outside code runs in this app.
 *
 * The plan is cached on the node so Home can mention it without asking Big Dipper on every page load.
 */
import { ctx } from './ctx.js';
import { config } from './config.js';
import { canonicalUrl, getNode } from './node.js';
import { callBigDipper, hostedByBigDipper } from './offsite.js';

export type Plan = {
  state: 'trial' | 'needs_card' | 'active' | 'past_due' | string;
  trialEnd: string | null; card: boolean; subscriptionId: string | null;
  nextCharge?: string | null; endsAt?: string | null; ended?: boolean; price?: string;
  /** When payment lapsed, when the grace period ends, and whether the node is paused now (see Big Dipper's billing). */
  lapsedAt?: string | null; pausedAt?: string | null; paused?: boolean;
  /** News from Big Dipper for every hosted node, such as a price or terms change at least 30 days ahead. */
  notice?: Notice | null;
};
export type Notice = { id: string; text: string; url: string | null };
/** noticeSeen: the notice the owner dismissed, so Home stops showing it. */
export type BillingState = { plan?: Plan | null; subscriptionId?: string | null; checkedAt?: string | null; off?: boolean; noticeSeen?: string | null };

const STALE_MS = 12 * 3600_000;

/** Paused: payment lapsed past its grace period. Kept in memory for the request gate (see app.ts). */
let paused = false;
export const isPaused = () => paused;
/** At boot: the last plan we heard, then a fresh look (a paused node only runs when someone visits). */
export async function loadPauseState(log: (m: string) => void) {
  if (!hostedByBigDipper()) return;
  paused = !!(await getNode()).billing?.plan?.paused;
  await refreshPlan().then((p) => { if (p.paused) log('Paused: the hosting payment lapsed. Only the owner can reach this Little Dipper.'); }).catch(() => {});
}
/** How close to the end of the trial Home starts mentioning it. */
const REMIND_DAYS = 7;

const returnUrl = async () => `${canonicalUrl(await getNode())}/admin/settings/hosting`;

/** The plan, fresh from Big Dipper (and remembered). */
export async function refreshPlan(): Promise<Plan> {
  const n = await getNode();
  let plan: Plan;
  try {
    plan = await callBigDipper<Plan>('billing.status', { subscriptionId: n.billing?.subscriptionId ?? undefined });
  } catch (e) {
    // Big Dipper hasn't switched billing on yet: nothing to show, and nothing to pay.
    if ((e as { code?: string }).code === 'billing_off') await ctx.store.update('nodes', n._id, { billing: { ...(n.billing ?? {}), off: true, checkedAt: new Date().toISOString() } });
    throw e;
  }
  paused = !!plan.paused;
  await ctx.store.update('nodes', n._id, { billing: { ...(n.billing ?? {}), plan, off: false, subscriptionId: plan.subscriptionId ?? n.billing?.subscriptionId ?? null, checkedAt: new Date().toISOString() } });
  return plan;
}

/** What the app shows, from the remembered plan. Refreshes in the background when it's old. */
export function planSummary(n: { billing?: BillingState }) {
  if (!hostedByBigDipper()) return { available: false as const };
  const b = n.billing ?? {};
  if (!b.checkedAt || Date.now() - Date.parse(b.checkedAt) > STALE_MS) void refreshPlan().catch(() => {});
  if (b.off) return { available: false as const };
  const p = b.plan ?? null;
  const daysLeft = p?.trialEnd ? Math.ceil((Date.parse(p.trialEnd) - Date.now()) / 86400_000) : null;
  const nudge = !p ? null
    : p.paused ? 'paused'
    : p.state === 'past_due' ? 'past_due'
    : p.state === 'needs_card' ? 'needs_card'
    : p.state === 'trial' && !p.card && daysLeft !== null && daysLeft <= REMIND_DAYS ? 'trial_ending'
    : null;
  const notice = p?.notice && p.notice.id !== b.noticeSeen ? p.notice : null;
  return { available: true as const, plan: p, daysLeft, nudge, notice, payOrigin: config.payOrigin || null };
}

/** The owner read Big Dipper's notice: stop showing it (a new notice shows again). */
export async function dismissNotice(id: string) {
  const n = await getNode();
  await ctx.store.update('nodes', n._id, { billing: { ...(n.billing ?? {}), noticeSeen: id.slice(0, 64) } });
  return planSummary(await getNode());
}

/** Stripe's checkout: in the pay window (embedded) or on Stripe's own page. */
export async function checkoutLink(embedded = false) {
  const r = await callBigDipper<{ url?: string; clientSecret?: string; payUrl?: string }>('billing.checkout', { returnUrl: await returnUrl(), embedded });
  // The app may only frame the pay window's own address (its security policy says so too).
  if (embedded && (!r.payUrl || !config.payOrigin || new URL(r.payUrl).origin !== config.payOrigin)) throw new Error('The pay window’s address isn’t the one this node trusts');
  return r;
}

/** Back from checkout: keep the subscription it made, then look again. */
export async function confirmCheckout(sessionId: string) {
  const { subscriptionId } = await callBigDipper<{ subscriptionId: string | null }>('billing.confirm', { sessionId });
  if (subscriptionId) {
    const n = await getNode();
    await ctx.store.update('nodes', n._id, { billing: { ...(n.billing ?? {}), subscriptionId } });
  }
  return refreshPlan();
}

export async function billingPortalLink() {
  const n = await getNode();
  return callBigDipper<{ url: string }>('billing.portal', { subscriptionId: n.billing?.subscriptionId ?? undefined, returnUrl: await returnUrl() });
}
