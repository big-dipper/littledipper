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
  /** What the owner and the recipient will read: scanned like the rest. */
  summary?: string;
  recipient?: string;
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

export type Found = 'card' | 'bank' | 'ssn' | 'password';

/** What goes out, decoded the ways a number can hide: %-encoding and + in addresses and forms, \u escapes in JSON. */
export function decoded(text: string) {
  let t = text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
  for (let i = 0; i < 2; i++) { try { t = decodeURIComponent(t.replace(/\+/g, ' ')); } catch { break; } }
  return t;
}

/** A card number: the right length for its brand, a known brand prefix, and a valid checksum (Luhn). */
function isCard(d: string) {
  if (!luhn(d)) return false;
  const n = d.length, two = +d.slice(0, 2), four = +d.slice(0, 4), six = +d.slice(0, 6);
  if (d[0] === '4') return [13, 16, 19].includes(n); // Visa
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return n === 16; // Mastercard
  if (two === 34 || two === 37) return n === 15; // American Express
  if (d.startsWith('6011') || d.startsWith('65') || (six >= 622126 && six <= 622925) || (+d.slice(0, 3) >= 644 && +d.slice(0, 3) <= 649)) return n >= 16 && n <= 19; // Discover
  if (four >= 3528 && four <= 3589) return n >= 16 && n <= 19; // JCB
  if (two === 36 || two === 38 || (+d.slice(0, 3) >= 300 && +d.slice(0, 3) <= 305)) return n >= 14 && n <= 19; // Diners
  if (d.startsWith('62')) return n >= 16 && n <= 19; // UnionPay
  return false;
}
const ibanOk = (raw: string) => {
  const s = raw.replace(/ /g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const moved = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let r = 0;
  for (const ch of moved) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
};

/**
 * Card, bank and Social Security numbers, and passwords, in what an assistant would send. The node looks for itself,
 * whatever the assistant declares. A strong safety net, not a guarantee: an assistant could still spread digits across
 * several requests. To keep false alarms rare, cards need a brand, a length and a checksum, and bank and Social
 * Security numbers need a label nearby ("routing", "account", "ssn").
 */
export function sensitiveIn(raw: string): Found | null {
  const text = decoded(raw);
  for (const m of text.matchAll(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g)) if (isCard(m[0].replace(/\D/g, ''))) return 'card';
  // A card split across fields, four digits at a time, under card-like names ("cc1": "4242", …).
  if (/card|cc|pan|cardnumber/i.test(text)) {
    const fours = [...text.matchAll(/(?<!\d)\d{4}(?!\d)/g)].map((m) => m[0]);
    for (let i = 0; i + 4 <= fours.length; i++) if (isCard(fours.slice(i, i + 4).join(''))) return 'card';
  }
  for (const m of text.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g)) if (ibanOk(m[0])) return 'bank';
  for (const m of text.matchAll(/(routing|aba|account|acct|iban|sort ?code)[^0-9]{0,24}(\d[\d -]{5,20}\d)/gi)) {
    const d = m[2].replace(/\D/g, '');
    if (/routing|aba/i.test(m[1]) ? aba(d) : d.length >= 6 && d.length <= 17) return 'bank';
  }
  for (const m of text.matchAll(/(ssn|social ?security|social_security|tax ?id|tin|itin)[^0-9]{0,24}(\d{3})[ -]?(\d{2})[ -]?(\d{4})(?!\d)/gi)) {
    if (m[2] !== '000' && m[2] !== '666' && m[2][0] !== '9' && m[3] !== '00' && m[4] !== '0000') return 'ssn';
  }
  if (/(?<!\d)(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\d)/.test(text) && /ssn|social|security|tax/i.test(text)) return 'ssn';
  if (/"?(password|passwd|passcode|pin|cvv|cvc)"?\s*[:=]/i.test(text)) return 'password';
  return null;
}

/** The refusal, never with the digits in it, and what to do instead. */
export const REFUSED_NUMBER = 'Little Dipper doesn’t send card, bank account or Social Security numbers, even with the owner’s OK. Ask the owner to enter it on the site themselves. Don’t reword or split the request to get it through.';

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
  // Card, bank and Social Security numbers are refused outright, even with an OK (owner, Dec 31): approving would
  // still hand the number over. Scanned in everything that leaves: the address, the body, and the summary and
  // recipient a link shows.
  const where = a.path ?? '';
  const found = sensitiveIn([where, a.body ?? '', a.summary ?? '', a.recipient ?? ''].join('\n'));
  if (found && found !== 'password') return { ok: false, refused: `It would send ${found === 'card' ? 'a card number' : found === 'bank' ? 'a bank account number' : 'a Social Security number'}. ${REFUSED_NUMBER}` };
  if (approved) return { ok: true, facts };

  const need = (id: ExceptionId, reason: string, canAdd = false): Decision => ({ ok: false, needsOk: { exception: id, reason, canAdd }, facts });

  // 1–4: always ask, every time. A password asks, once only: creating an account may need one.
  if (found === 'password') return need('sensitive', 'It would send a password.');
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
