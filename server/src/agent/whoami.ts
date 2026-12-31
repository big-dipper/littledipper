/** An assistant's agent permissions, as it reads them in whoami: so the rules explain themselves. */
import { EXCEPTIONS, PURPOSES } from './purposes.js';
import { FACTS, policyFor } from './policy.js';
import { shownIdentity } from './identity.js';

export async function agentRules(partyId: string) {
  const p = await policyFor(partyId);
  return {
    paused: p.paused,
    mayDo: PURPOSES.filter((x) => p.purposes.includes(x.id)).map((x) => ({ purpose: x.id, label: x.label, means: x.forAssistant, ...(x.checkingSitesOnly ? { onlyOnSitesThatCheckAgentIds: true } : {}) })),
    alwaysAsksFirst: EXCEPTIONS.map((e) => e.label),
    notAllowedYet: PURPOSES.filter((x) => !p.purposes.includes(x.id)).map((x) => ({ purpose: x.id, label: x.label })),
    howItWorks: 'You may do what is in mayDo for the owner without asking. For anything in notAllowedYet, or anything in alwaysAsksFirst, the tool answers needs_ok with a link: show it to the owner, who can allow it once or add it to your permissions. Card, bank account and Social Security numbers are never sent, even with the owner’s OK: ask the owner to enter them on the site themselves. A password always asks the owner first.',
    // Exactly what goes out: a verified agent ID always carries "a real person" (the live selfie check) too.
    sitesSee: await (async () => {
      const { shown, identity } = await shownIdentity(FACTS.filter((f) => p.facts[f.key] !== 'off').map((f) => f.key));
      const facts = FACTS.filter((f) => p.facts[f.key] !== 'off').map((f) => ({ fact: f.key, label: f.label, ...(p.facts[f.key] === 'ask' ? { asksFirst: true } : {}) }));
      return [...(identity?.disclosures.person ? [{ fact: 'person', label: 'A real person (a live selfie matched to the ID)' }] : []), ...facts.map((f) => (f.fact === 'name' ? { ...f, value: shown.name, verified: shown.nameVerified } : shown.verified ? f : { ...f, notShownUntilVerified: true }))];
    })(),
  };
}
