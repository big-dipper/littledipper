/**
 * The owner's OK: when an assistant asks for something outside its permissions (or one of the five that always
 * ask), the node keeps the ask here and gives the assistant a link. The owner opens it on their node and answers
 * with a passkey. "Allow once" is good for exactly that request, once, for 15 minutes; "Add to permissions" (only
 * for something that didn't clearly fit) adds the purpose for good.
 */
import { ctx } from '../ctx.js';
import { canonicalJson, newId, sha256 } from '../crypto.js';
import { bad, HttpError, notFound } from '../auth.js';
import { canonicalUrl, getNode } from '../node.js';
import type { Doc } from '../store/index.js';
import type { ExceptionId, PurposeId } from './purposes.js';
import { addPurpose } from './policy.js';

export type AgentOkInput = {
  partyId: string; keyId: string; by: string; kind: 'request' | 'link';
  purpose: PurposeId; host: string | null; summary: string; exception: ExceptionId; reason: string; canAdd: boolean;
  /** What the request is, exactly: an OK only lets this one through. */
  requestHash: string;
  /** What the owner sees: where, how and what (never a secret: those are refused before they get here). */
  detail: { method?: string; url?: string; recipient?: string; facts: string[] };
};
export type AgentOkDoc = Doc & AgentOkInput & {
  status: 'pending' | 'approved' | 'declined' | 'expired' | 'used';
  choice: 'once' | 'add' | null;
  createdAt: string; decidedAt: string | null; expiresAt: string;
};

const PENDING_MS = 60 * 60_000;
const USE_WITHIN_MS = 15 * 60_000;

export const requestHash = (x: unknown) => sha256(canonicalJson(x));

export const okUrl = async (id: string) => `${canonicalUrl(await getNode())}/ok/${id}`;

/** One pending OK per exact ask: asking twice gives the same link. */
export async function askOwner(o: AgentOkInput): Promise<AgentOkDoc> {
  const same = (await ctx.store.find<AgentOkDoc>('agentOks', { partyId: o.partyId, requestHash: o.requestHash, status: 'pending' }))
    .find((x) => Date.parse(x.expiresAt) > Date.now());
  if (same) return same;
  const now = Date.now();
  const doc: AgentOkDoc = { _id: newId('aok'), ...o, status: 'pending', choice: null, createdAt: new Date(now).toISOString(), decidedAt: null, expiresAt: new Date(now + PENDING_MS).toISOString() };
  await ctx.store.insert('agentOks', doc);
  return doc;
}

/** An approved OK for exactly this request, still fresh: used up as it's taken. */
export async function takeApproved(partyId: string, okId: string | undefined, hash: string): Promise<AgentOkDoc | null> {
  if (!okId) return null;
  const o = await ctx.store.get<AgentOkDoc>('agentOks', okId);
  if (!o || o.partyId !== partyId || o.requestHash !== hash || o.status !== 'approved') return null;
  if (o.choice === 'once' && Date.parse(o.decidedAt ?? '') + USE_WITHIN_MS < Date.now()) return null;
  if (o.choice === 'once') await ctx.store.update('agentOks', o._id, { status: 'used' });
  return o;
}

/** Where an OK stands, for the assistant asking again. */
export async function okState(partyId: string, okId: string) {
  const o = await ctx.store.get<AgentOkDoc>('agentOks', okId);
  if (!o || o.partyId !== partyId) return null;
  if (o.status === 'pending' && Date.parse(o.expiresAt) < Date.now()) return 'expired';
  return o.status;
}

export async function pendingOks() {
  return (await ctx.store.find<AgentOkDoc>('agentOks', { status: 'pending' }, { sort: { createdAt: -1 } })).filter((o) => Date.parse(o.expiresAt) > Date.now());
}

export async function getOk(id: string) {
  const o = await ctx.store.get<AgentOkDoc>('agentOks', id);
  if (!o) throw notFound('ok_not_found');
  if (o.status === 'pending' && Date.parse(o.expiresAt) < Date.now()) return { ...o, status: 'expired' as const };
  return o;
}

/** The owner's answer (the route checks the passkey first). */
export async function decideOk(id: string, choice: 'once' | 'add' | 'decline') {
  const o = await getOk(id);
  if (o.status !== 'pending') throw new HttpError(409, 'already_decided', o.status === 'expired' ? 'This ask has expired. The assistant can ask again.' : 'You already answered this.');
  if (choice === 'add' && !o.canAdd) throw bad('cannot_add', 'This one can only be allowed once.');
  const now = new Date().toISOString();
  if (choice === 'decline') { await ctx.store.update('agentOks', id, { status: 'declined', decidedAt: now }); return { ...o, status: 'declined' as const, decidedAt: now }; }
  if (choice === 'add') await addPurpose(o.partyId, o.purpose);
  await ctx.store.update('agentOks', id, { status: 'approved', choice, decidedAt: now });
  return { ...o, status: 'approved' as const, choice, decidedAt: now };
}
