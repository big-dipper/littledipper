/**
 * One path for everything an assistant does for the owner out in the world: decide, and either go ahead, ask the
 * owner (an OK link), or refuse with the reason. Every outcome is in the activity log, with the assistant and model.
 */
import { audit, ownerActor } from '../audit.js';
import type { ApiKeyDoc } from '../auth.js';
import { decide, type Ask } from './decide.js';
import { askOwner, okState, okUrl, requestHash, takeApproved } from './oks.js';
import { actingAs } from './identity.js';
import { purpose as findPurpose, type PurposeId } from './purposes.js';
import type { FactKey } from './policy.js';

export type ActResult =
  | { go: true; facts: FactKey[]; assistant: string; model: string | null }
  | { go: false; status: 'needs_ok'; okId: string; okUrl: string; reason: string; tell: string }
  | { go: false; status: 'refused' | 'declined' | 'expired'; reason: string };

export async function act(key: ApiKeyDoc, ask: Ask, what: unknown, o: { okId?: string; summary: string; detail: { method?: string; url?: string; recipient?: string } }): Promise<ActResult> {
  const partyId = ask.partyId;
  const hash = requestHash(what);
  const who = await actingAs(partyId);
  const label = findPurpose(ask.purpose)?.label ?? ask.purpose;

  // Asking again with an OK: only exactly what the owner saw goes through, once.
  if (o.okId) {
    const st = await okState(partyId, o.okId);
    if (st === 'declined') return { go: false, status: 'declined', reason: 'The owner said no to this.' };
    if (st === 'expired') return { go: false, status: 'expired', reason: 'The owner didn’t answer in time. Ask again if it’s still needed.' };
  }
  const approved = await takeApproved(partyId, o.okId, hash);
  const d = await decide(ask, !!approved);
  if (d.ok) return { go: true, facts: d.facts, ...who };

  if ('refused' in d) {
    await audit({ actor: ownerActor(key._id), action: 'agent.refused', resource: `parties/${partyId}`, text: `${key.name} was stopped: ${d.refused}`, tone: 'system', meta: { purpose: ask.purpose, host: ask.host ?? null, assistant: who.assistant, model: who.model } }).catch(() => {});
    return { go: false, status: 'refused', reason: d.refused };
  }
  const pending = await askOwner({
    partyId, keyId: key._id, by: key.name, kind: ask.kind, purpose: ask.purpose as PurposeId, host: ask.host ?? null, summary: o.summary,
    exception: d.needsOk.exception, reason: d.needsOk.reason, canAdd: d.needsOk.canAdd, requestHash: hash, detail: { ...o.detail, facts: d.facts },
  });
  const url = await okUrl(pending._id);
  return {
    go: false, status: 'needs_ok', okId: pending._id, okUrl: url, reason: d.needsOk.reason,
    tell: `This needs the owner’s OK (${label}: ${d.needsOk.reason}). Show them this link and wait: ${url} When they’ve answered, call again with the same input plus okId "${pending._id}".`,
  };
}
