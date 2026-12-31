/**
 * The vouched link: the line an assistant puts in emails and forms it writes for the owner,
 * "✓ Jane Rivera · verified agent ID · jane.mylittledipper.org/a/k3J9x2". The short link opens Big Dipper's check
 * page, which reads /public/agent/:id from this node and checks every signature in the visitor's browser.
 *
 * A link names who it was for, so a forwarded one is plain to see (there's no recipient key to bind it to). It
 * lasts 90 days, and the owner can withdraw it any time. Opens are counted, never who opened it.
 */
import crypto from 'node:crypto';
import { ctx } from '../ctx.js';
import { sign } from '../crypto.js';
import { canonicalUrl, displayAddr, getNode } from '../node.js';
import { checkPage } from '../publicProfile.js';
import { config } from '../config.js';
import type { Doc } from '../store/index.js';
import type { FactKey } from './policy.js';
import type { PurposeId } from './purposes.js';
import { shownIdentity } from './identity.js';

export type AgentLinkDoc = Doc & {
  partyId: string; keyId: string; assistant: string; model: string | null; purpose: PurposeId;
  recipient: string; summary: string; facts: FactKey[]; kind: 'message' | 'request';
  createdAt: string; expiresAt: string; withdrawnAt: string | null; opens: number;
};

export const LINK_DAYS = { message: 90, request: 30 };

export async function newLink(x: Omit<AgentLinkDoc, '_id' | 'createdAt' | 'expiresAt' | 'withdrawnAt' | 'opens'>): Promise<AgentLinkDoc> {
  const now = Date.now();
  const doc = { _id: crypto.randomBytes(10).toString('base64url'), ...x, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + LINK_DAYS[x.kind as AgentLinkDoc["kind"]] * 86400_000).toISOString(), withdrawnAt: null, opens: 0 } as AgentLinkDoc;
  await ctx.store.insert('agentLinks', doc);
  return doc;
}

export const shortUrl = async (id: string) => `${canonicalUrl(await getNode())}/a/${id}`;

/** Where the short link goes: Big Dipper's check page, with this node's address and the link's id. */
export async function checkUrl(id: string) {
  const n = await getNode();
  return `${checkPage(config.bigDipperUrl || 'https://big-dipper-service.onrender.com')}#agent=${encodeURIComponent(`${displayAddr(canonicalUrl(n))}/${id}`)}`;
}

/** The line to paste, worded by whether a verified name stands behind it. */
export async function linkLine(l: AgentLinkDoc) {
  const { shown } = await shownIdentity(l.facts);
  // The full address, https:// and all, so every email app makes it a link.
  const url = await shortUrl(l._id);
  const who = shown.name ?? 'The owner';
  // Plain words for someone who's never heard of agent IDs (owner, Dec 31): who's acting, for whom, and where to check.
  return shown.nameVerified ? `✓ Verified: an AI assistant acting for ${who} · Check it: ${url}` : `An AI assistant acting for ${who} (name not verified) · Check it: ${url}`;
}

/**
 * Big Dipper's signed answer to "does this statement still stand?", fetched by the node and handed on with the
 * vouch, so Big Dipper never learns who is checking. Kept for a few hours; the checker asks Big Dipper itself when
 * it's missing or stale.
 */
const statusCache = new Map<string, { at: number; v: unknown }>();
async function signedStatus(url: string | undefined): Promise<unknown> {
  if (!url || !/^https?:\/\//.test(url)) return null;
  const hit = statusCache.get(url);
  if (hit && Date.now() - hit.at < 3 * 3600_000) return hit.v;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const v = r.ok ? await r.json() as { signature?: string } : null;
    const good = v && typeof v.signature === 'string' ? v : null;
    statusCache.set(url, { at: Date.now(), v: good });
    return good;
  } catch { return hit?.v ?? null; }
}

/**
 * What the check page reads. With ?challenge= the node signs everything it says with its own key, so a copy
 * served from somewhere else doesn't pass.
 */
export async function vouch(l: AgentLinkDoc, challenge: string | null) {
  const n = await getNode();
  const { shown, identity } = await shownIdentity(l.facts);
  const body = {
    type: 'littledipper.agent-vouch', version: 1, id: l._id,
    node: { address: canonicalUrl(n), nodeId: n._id },
    assistant: l.assistant, purpose: l.purpose, recipient: l.recipient, summary: l.summary, kind: l.kind,
    createdAt: l.createdAt, expiresAt: l.expiresAt,
    shown: { name: shown.name, nameVerified: shown.nameVerified, ...shown.values },
    identity: identity ? { ...identity, status: await signedStatus((identity.statement as { status?: string }).status) } : null,
  };
  if (!challenge) return body;
  const proof = { challenge, at: new Date().toISOString() };
  return { ...body, proof: { ...proof, signature: sign(ctx.keys.signing.privateKey, { ...body, proof }) } };
}
