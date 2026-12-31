/**
 * Agent permissions: one policy per assistant (a party with an app key, from outside over MCP or a model in the
 * chat panel). Separate from its share: the share is what it may read and change here; the policy is what it may
 * do out in the world for the owner, and what those it contacts learn about the owner (agent ID).
 *
 * A new assistant starts with no purposes. Facts start at their defaults (owner, Dec 31): the one verified name,
 * over 18 and over 21 shown; legal name, birth date and country off.
 */
import { ctx } from '../ctx.js';
import { bad } from '../auth.js';
import type { Doc } from '../store/index.js';
import { PURPOSES, type PurposeId } from './purposes.js';

export type FactKey = 'name' | 'over18' | 'over21' | 'legalName' | 'birthDate' | 'documentCountry';
export type FactSetting = 'always' | 'ask' | 'off';

export const FACTS: { key: FactKey; label: string; default: FactSetting }[] = [
  { key: 'name', label: 'Your name', default: 'always' },
  { key: 'over18', label: 'Over 18', default: 'always' },
  { key: 'over21', label: 'Over 21', default: 'always' },
  { key: 'legalName', label: 'Legal name', default: 'off' },
  { key: 'birthDate', label: 'Date of birth', default: 'off' },
  { key: 'documentCountry', label: 'Country that issued your ID', default: 'off' },
];
const FACT_KEYS = FACTS.map((f) => f.key);
const SETTINGS: FactSetting[] = ['always', 'ask', 'off'];

export type AgentPolicyDoc = Doc & { purposes: PurposeId[]; facts: Record<FactKey, FactSetting>; paused: boolean; updatedAt: string };

const defaults = (partyId: string): AgentPolicyDoc => ({
  _id: partyId, purposes: [], facts: Object.fromEntries(FACTS.map((f) => [f.key, f.default])) as Record<FactKey, FactSetting>, paused: false, updatedAt: new Date().toISOString(),
});

/** The assistant's policy, with defaults for anything never set. */
export async function policyFor(partyId: string): Promise<AgentPolicyDoc> {
  const d = defaults(partyId);
  const p = await ctx.store.get<AgentPolicyDoc>('agentPolicies', partyId);
  return p ? { ...d, ...p, facts: { ...d.facts, ...p.facts }, purposes: p.purposes.filter((x) => PURPOSES.some((y) => y.id === x)) } : d;
}

export type PolicyPatch = { purposes?: unknown; facts?: unknown; paused?: unknown };

/** Check a change from the owner and save it. Unknown purposes or settings are refused, never dropped silently. */
export async function savePolicy(partyId: string, b: PolicyPatch): Promise<AgentPolicyDoc> {
  const cur = await policyFor(partyId);
  const next = { ...cur };
  if (b.purposes !== undefined) {
    if (!Array.isArray(b.purposes)) throw bad('invalid_value', 'purposes must be a list');
    const unknown = b.purposes.filter((x) => !PURPOSES.some((p) => p.id === x));
    if (unknown.length) throw bad('unknown_purpose', `Unknown purpose: ${unknown.join(', ')}`);
    next.purposes = PURPOSES.map((p) => p.id).filter((id) => (b.purposes as unknown[]).includes(id));
  }
  if (b.facts !== undefined) {
    if (!b.facts || typeof b.facts !== 'object') throw bad('invalid_value', 'facts must be an object');
    for (const [k, v] of Object.entries(b.facts as Record<string, unknown>)) {
      if (!FACT_KEYS.includes(k as FactKey)) throw bad('unknown_fact', `Unknown fact: ${k}`);
      if (!SETTINGS.includes(v as FactSetting)) throw bad('invalid_value', `${k} must be always, ask or off`);
      next.facts = { ...next.facts, [k]: v as FactSetting };
    }
  }
  if (b.paused !== undefined) next.paused = b.paused === true;
  next.updatedAt = new Date().toISOString();
  if (await ctx.store.get('agentPolicies', partyId)) await ctx.store.update('agentPolicies', partyId, { purposes: next.purposes, facts: next.facts, paused: next.paused, updatedAt: next.updatedAt });
  else await ctx.store.insert('agentPolicies', next);
  return next;
}

/** Add one purpose (from an OK's "Add to permissions"). */
export async function addPurpose(partyId: string, id: PurposeId) {
  const p = await policyFor(partyId);
  if (!p.purposes.includes(id)) await savePolicy(partyId, { purposes: [...p.purposes, id] });
}
