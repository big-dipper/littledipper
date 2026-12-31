/**
 * What sites and recipients learn about the owner from their agent ID: one name, and the facts the policy shows,
 * each backed by Big Dipper's signed statement where there is one.
 *
 * The one name (owner, Dec 31): the name checked against the ID. That's the name the owner goes by when it matches
 * the ID, otherwise the name on the ID. Big Dipper signs it as its own fact, `name`, so the full legal name needn't
 * be shown. Older statements have no `name`: the legal name stands in. Not verified (or the profile no longer
 * matches the ID): the name they go by, marked "Not verified".
 */
import { ctx } from '../ctx.js';
import { getNode } from '../node.js';
import { publicName } from '../profile.js';
import { profileMatch } from '../verification.js';
import type { PublicProfileDoc } from '../federation.js';
import type { AiModelDoc } from '../ai/models.js';
import type { PartyDoc } from '../federation.js';
import type { FactKey } from './policy.js';

export type Shown = { name: string | null; nameVerified: boolean; verified: boolean; values: Partial<Record<FactKey, unknown>> };
export type IdentityPart = { statement: unknown; signature: string; disclosures: Record<string, { salt: string; value: unknown }> } | null;

/** The name and facts this agent ID shows now, and the signed disclosures behind them. */
export async function shownIdentity(facts: FactKey[]): Promise<{ shown: Shown; identity: IdentityPart }> {
  const v = (await getNode()).verification;
  const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
  const goBy = (await publicName(pp ?? null)) || null;
  const m = v?.statement ? await profileMatch() : null;
  // Legal name and birth date still match the ID: the statement stands for this profile.
  const stands = !!m && m.lines.filter((l) => l.key !== 'publicName').every((l) => l.ok);
  const d = v?.disclosures;
  if (!stands || !v?.statement || !v.signature || !d) return { shown: { name: goBy, nameVerified: false, verified: false, values: {} }, identity: null };

  const out: Record<string, { salt: string; value: unknown }> = {};
  const values: Partial<Record<FactKey, unknown>> = {};
  if (d.person) out.person = d.person;
  let name: string | null = goBy, nameVerified = false;
  if (facts.includes('name')) {
    const signedName = d.name ? String(d.name.value ?? '') : null;
    if (signedName) { name = signedName; nameVerified = true; out.name = d.name; }
    else if (d.legalName) { name = String(d.legalName.value); nameVerified = true; out.legalName = d.legalName; }
  }
  for (const f of facts) {
    if (f === 'name' || !d[f]) continue;
    out[f] = d[f];
    values[f] = d[f].value;
  }
  return { shown: { name, nameVerified, verified: true, values }, identity: { statement: v.statement, signature: v.signature, disclosures: out } };
}

/** Who's acting, as sites see it: the assistant's own name, or "Little Dipper AI Assistant" for a model in the chat panel. The model only goes in the owner's log. */
export async function actingAs(partyId: string): Promise<{ assistant: string; model: string | null }> {
  const m = await ctx.store.findOne<AiModelDoc & { _id: string }>('aiModels', { partyId });
  if (m) return { assistant: 'Little Dipper AI Assistant', model: m.model };
  const p = await ctx.store.get<PartyDoc>('parties', partyId);
  return { assistant: p?.name ?? 'An assistant', model: null };
}
