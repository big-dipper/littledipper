/** An assistant's agent permissions, as it reads them in whoami: so the rules explain themselves. */
import { EXCEPTIONS, PURPOSES } from './purposes.js';
import { FACTS, policyFor } from './policy.js';

export async function agentRules(partyId: string) {
  const p = await policyFor(partyId);
  return {
    paused: p.paused,
    mayDo: PURPOSES.filter((x) => p.purposes.includes(x.id)).map((x) => ({ purpose: x.id, label: x.label, means: x.forAssistant, ...(x.checkingSitesOnly ? { onlyOnSitesThatCheckAgentIds: true } : {}) })),
    alwaysAsksFirst: EXCEPTIONS.map((e) => e.label),
    othersCanBeAsked: PURPOSES.filter((x) => !p.purposes.includes(x.id)).map((x) => x.id),
    sitesSee: FACTS.filter((f) => p.facts[f.key] !== 'off').map((f) => ({ fact: f.key, label: f.label, ...(p.facts[f.key] === 'ask' ? { asksFirst: true } : {}) })),
  };
}
