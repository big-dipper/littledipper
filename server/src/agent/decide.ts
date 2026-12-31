/**
 * Whether an assistant may do something now, needs the owner's OK first, or is refused. One function, used for
 * signed requests and vouched links alike, so the rules can't drift apart.
 *
 * What the node enforces itself: the purpose list, Pause, the hard checks (card, bank and SSN numbers in what it
 * sends, money pages), facts set to "Ask each time", and rate limits. What it can't see for itself (that a request
 * agrees to a contract, or can't be undone) the assistant declares in `involves`; the tool and the MCP
 * instructions tell it to. The purpose is signed into every request, so a site can refuse one that doesn't fit.
 */
import { purpose as findPurpose, exception, type ExceptionId, type PurposeId } from './purposes.js';
import { policyFor, type FactKey } from './policy.js';

export type Involves = 'obligation' | 'money' | 'sensitive' | 'irreversible';
export const INVOLVES: Involves[] = ['obligation', 'money', 'sensitive', 'irreversible'];

export type Ask = {
  partyId: string;
  purpose: string;
  kind: 'request' | 'link';
  /** For requests: where it goes, how, and what it carries. */
  host?: string;
  path?: string;
  method?: string;
  body?: string;
  involves?: string[];
  /** For requests: whether the site says it checks agent IDs. */
  siteChecks?: boolean;
};

export type Decision =
  | { ok: true; facts: FactKey[] }
  | { ok: false; refused: string }
  | { ok: false; needsOk: { exception: ExceptionId; reason: string; canAdd: boolean }; facts: FactKey[] };

// ── hard checks: what the node sees for itself in what's sent ─────────────

function luhn(d: string) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
const aba = (d: string) => d.length === 9 && (3 * (+d[0] + +d[3] + +d[6]) + 7 * (+d[1] + +d[4] + +d[7]) + (+d[2] + +d[5] + +d[8])) % 10 === 0;

/** A card, bank or national ID number in the text: these always ask, whatever the assistant says. */
export function sensitiveIn(text: string): ExceptionId | null {
  for (const m of text.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length >= 13 && d.length <= 19 && luhn(d)) return 'money';
  }
  // A card split across fields, four digits at a time ("cc1": "4242", "cc2": "4242", …).
  const fours = [...text.matchAll(/(?<!\d)\d{4}(?!\d)/g)].map((m) => m[0]);
  for (let i = 0; i + 4 <= fours.length; i++) if (luhn(fours.slice(i, i + 4).join(''))) return 'money';
  if (/(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/.test(text)) return 'sensitive';
  if (/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}\b/.test(text)) return 'money'; // IBAN
  for (const m of text.matchAll(/(routing|aba|account)[^0-9]{0,24}(\d{9})(?!\d)/gi)) if (aba(m[2]) || /account/i.test(m[1])) return 'money';
  if (/"?(password|passwd|pin|cvv|cvc)"?\s*[:=]/i.test(text)) return 'sensitive';
  return null;
}

const MONEY_HOSTS = ['paypal.com', 'venmo.com', 'cash.app', 'checkout.stripe.com', 'pay.google.com', 'wise.com', 'zellepay.com', 'coinbase.com', 'robinhood.com'];
const MONEY_PATH = /\/(checkout|payment|payments|pay|billing|cart|purchase|order|subscribe|donate)(\/|$|\?)/i;

/** A page where money moves. */
export function moneyPlace(host = '', path = '') {
  const h = host.toLowerCase();
  return MONEY_HOSTS.some((m) => h === m || h.endsWith('.' + m)) || /(^|\.)(bank|banking)\./.test(h) || MONEY_PATH.test(path);
}

// ── rate limits, per assistant ────────────────────────────────────────────

const hits = new Map<string, number[]>();
function over(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  return false;
}
export const LIMITS = { perMinute: 30, perDay: 300, perHostMinute: 10, linksPerDay: 50 };
function limited(a: Ask) {
  if (a.kind === 'link') return over(`link:${a.partyId}`, LIMITS.linksPerDay, 86400_000) ? 'Too many links today. Try again tomorrow.' : null;
  if (over(`min:${a.partyId}`, LIMITS.perMinute, 60_000)) return `At most ${LIMITS.perMinute} requests a minute.`;
  if (over(`day:${a.partyId}`, LIMITS.perDay, 86400_000)) return `At most ${LIMITS.perDay} requests a day.`;
  if (a.host && over(`host:${a.partyId}:${a.host}`, LIMITS.perHostMinute, 60_000)) return `At most ${LIMITS.perHostMinute} requests a minute to one site.`;
  return null;
}

/** Only for tests. */
export const resetLimits = () => hits.clear();

/**
 * The decision. `approved` is set when the owner already OK'd exactly this (see oks.ts): it lets an exception or a
 * purpose outside the permissions through once, but never a paused assistant or an unknown purpose.
 */
export async function decide(a: Ask, approved = false): Promise<Decision> {
  const pol = await policyFor(a.partyId);
  if (pol.paused) return { ok: false, refused: 'The owner has paused this assistant’s agent permissions.' };
  const p = findPurpose(a.purpose);
  if (!p) return { ok: false, refused: `Unknown purpose "${a.purpose}". Use one from whoami.` };
  if (a.method && !p.methods.includes(a.method as 'GET')) return { ok: false, refused: `${p.label} allows ${p.methods.join(' and ')} only.` };
  const why = limited(a);
  if (why) return { ok: false, refused: why };

  // What the recipient will learn: facts set to "Ask each time" need an OK, like an exception.
  const facts = (Object.entries(pol.facts) as [FactKey, string][]).filter(([, v]) => v !== 'off').map(([k]) => k);
  const askFacts = (Object.entries(pol.facts) as [FactKey, string][]).filter(([, v]) => v === 'ask').map(([k]) => k);
  const hardFirst = sensitiveIn(`${(() => { try { return decodeURIComponent(a.path ?? ''); } catch { return a.path ?? ''; } })()}\n${a.body ?? ''}`);
  if (hardFirst) return { ok: false, refused: hardFirst === 'money' ? 'It would send a card or bank account number. Little Dipper never sends those in a request, even with the owner’s OK.' : 'It would send an ID number or a password. Little Dipper never sends those in a request, even with the owner’s OK.' };
  if (approved) return { ok: true, facts };

  const need = (id: ExceptionId, reason: string, canAdd = false): Decision => ({ ok: false, needsOk: { exception: id, reason, canAdd }, facts });

  // 1–4: always ask, every time.
  if (a.kind === 'request' && moneyPlace(a.host, a.path)) return need('money', 'It’s a page where money changes hands.');
  for (const i of a.involves ?? []) {
    if (i === 'obligation') return need('obligation', 'It would agree to a paid plan, a contract or another obligation.');
    if (i === 'money') return need('money', 'It involves money or a financial account.');
    if (i === 'sensitive') return need('sensitive', 'It would share sensitive details.');
    if (i === 'irreversible') return need('irreversible', 'It would be hard to undo.');
  }
  // 5: doesn't clearly fit. The owner can allow it once or add the purpose.
  if (!pol.purposes.includes(p.id as PurposeId)) return need('unclear', `“${p.label}” isn’t in its permissions yet.`, true);
  if (p.checkingSitesOnly && a.kind === 'request' && !a.siteChecks) return need('unclear', `${a.host ?? 'This site'} doesn’t check agent IDs, so creating an account there needs your OK.`);
  if (askFacts.length) return need('unclear', `You asked to be asked before it shares: ${askFacts.join(', ')}.`);
  return { ok: true, facts };
}

export const exceptionLabel = (id: ExceptionId) => exception(id).label;
