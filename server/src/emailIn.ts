/**
 * Email in (LD-128): a hosted Little Dipper has an address that matches its web address (jane.mylittledipper.org →
 * jane@mylittledipper.org). The owner forwards a bill, receipt or confirmation to it, or has Gmail forward certain
 * senders automatically, and it's filed in Documents. Little Dipper never connects to a mailbox: it only sees what the
 * owner sends.
 *
 * The way in: Cloudflare receives the mail for the zone and hands it to Big Dipper, which passes it on to this node
 * signed (POST /peer/email). Nothing is kept along the way.
 *
 * Who may send: only the owner, and that's checked here, by the node itself, from the message's own signatures:
 *   1. forwarded by hand: From is one of the owner's email addresses (Contact methods), with a DKIM signature from
 *      that address's domain, so nobody can pretend to be them;
 *   2. forwarded automatically by Gmail (a filter): the message keeps its original sender, so instead Google's ARC
 *      seal and the address Google forwarded it for must be the owner's;
 *   3. Gmail's "confirm this forwarding address" email, so setting up a filter is one click.
 * Anything else is turned away at the door. There's no queue of strangers and nothing for the owner to approve.
 *
 * What it becomes: each attachment (photo or PDF) is a document in the inbox of Documents; an email without one is kept
 * as a PDF of its text. The email's text goes with it, searchable. It's data: assistants read it as such.
 */
import PostalMime from 'postal-mime';
import { authenticate } from 'mailauth';
import { getDomain } from 'tldts';
import { ctx } from './ctx.js';
import { audit, systemActor } from './audit.js';
import { canonicalUrl, getNode, type NodeDoc } from './node.js';
import { createDocument, checkText } from './documents.js';
import { FILE_TYPES, MAX_FILE_BYTES, saveFile, type Source } from './files.js';
import { hostedByBigDipper } from './offsite.js';
import { ownerEmails } from './profile.js';
import { textPdf } from './textPdf.js';

/** The largest email accepted (Big Dipper's relay says so too). */
export const EMAIL_MAX_BYTES = 15 * 1024 * 1024;
const DAILY_CAP = 100;
const MAX_ATTACHMENTS = 10;
const ZONE = () => (process.env.LD_EMAIL_ZONE || 'mylittledipper.org').toLowerCase();
const FROM_EMAIL: Source = { type: 'system', id: 'email' };

export type EmailInState = {
  lastAt?: string | null; count?: number; day?: string; today?: number;
  /** Gmail's "confirm forwarding" email, waiting for the owner's click. */
  confirm?: { url: string | null; code: string | null; at: string } | null;
};

/** This node's address, if it has one: only nodes Big Dipper hosts at a short address in the zone. */
export function emailAddress(n: Parameters<typeof canonicalUrl>[0]): string | null {
  if (!hostedByBigDipper()) return null;
  if (process.env.LD_EMAIL_ADDRESS) return process.env.LD_EMAIL_ADDRESS.toLowerCase(); // local development only
  const host = (() => { try { return new URL(canonicalUrl(n)).hostname.toLowerCase(); } catch { return ''; } })();
  const zone = ZONE();
  if (!host.endsWith(`.${zone}`)) return null;
  const label = host.slice(0, -zone.length - 1);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ? `${label}@${zone}` : null;
}

export async function emailStatus(n: NodeDoc & { emailIn?: EmailInState }) {
  const address = emailAddress(n);
  if (!address) return { available: false as const };
  const s = n.emailIn ?? {};
  return { available: true as const, address, from: await ownerEmails(), lastAt: s.lastAt ?? null, count: s.count ?? 0, confirm: s.confirm ?? null };
}

const sameOrg = (a: string, b: string) => !!a && !!b && (getDomain(a.toLowerCase()) ?? a.toLowerCase()) === (getDomain(b.toLowerCase()) ?? b.toLowerCase());
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** The newest ARC set's signing domain and the headers its message signature covers. */
function newestArc(raw: string) {
  const head = raw.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ');
  let best: { i: number; d: string; h: string[] } | null = null;
  for (const m of head.matchAll(/^ARC-Message-Signature:(.*)$/gim)) {
    const tags = Object.fromEntries(m[1].split(';').map((t) => t.trim().split('=')).filter((x) => x.length >= 2).map(([k, ...v]) => [k.trim().toLowerCase(), v.join('=').trim()]));
    const i = Number(tags.i);
    if (Number.isFinite(i) && (!best || i > best.i)) best = { i, d: lower(tags.d), h: lower(tags.h).split(':').map((x) => x.trim()) };
  }
  return best;
}

export type Verdict = { ok: true; how: 'forwarded' | 'auto_forwarded' | 'gmail_confirm'; by: string } | { ok: false; reason: string; unlisted?: string };

/** Is this email from the owner? Only the message's own signatures count (see the top of this file). */
export async function checkSender(raw: Buffer, envelopeFrom: string, owners: string[], fromHeader: string, resolver?: (name: string, rr: string) => Promise<unknown>): Promise<Verdict> {
  const auth = await authenticate(raw, { sender: envelopeFrom || undefined, disableBimi: true, mta: 'little-dipper', ...(resolver ? { resolver: resolver as never } : {}) });
  const from = lower(fromHeader);
  const fromDomain = from.split('@')[1] ?? '';
  const signedBy = (domain: string) => (auth.dkim?.results ?? []).some((r: { status?: { result?: string }; signingDomain?: string }) => r.status?.result === 'pass' && sameOrg(r.signingDomain ?? '', domain));

  // 1. Forwarded by hand, from one of the owner's addresses.
  if (owners.includes(from) && signedBy(fromDomain)) return { ok: true, how: 'forwarded', by: from };
  // 3. Gmail asking to confirm a forwarding filter.
  if (from === 'forwarding-noreply@google.com' && signedBy('google.com')) return { ok: true, how: 'gmail_confirm', by: from };
  // 2. Forwarded automatically by Gmail: sealed by Google, for one of the owner's addresses.
  const arc = newestArc(raw.toString('latin1'));
  if (auth.arc && auth.arc.status?.result === 'pass' && arc && sameOrg(arc.d, 'google.com')) {
    const text = raw.toString('latin1');
    const xff = arc.h.includes('x-forwarded-for') ? lower(text.match(/^X-Forwarded-For:\s*([^\s,]+)/im)?.[1]) : '';
    // Gmail's envelope sender names the forwarding account: bryan+caf_=jane=mylittledipper.org@gmail.com
    const caf = lower(envelopeFrom).match(/^([^+@]+)\+caf_=[^@]*@(.+)$/);
    const forwarder = xff || (caf ? `${caf[1]}@${caf[2]}` : '');
    if (forwarder && owners.includes(forwarder)) return { ok: true, how: 'auto_forwarded', by: forwarder };
    // Provably forwarded by this Gmail account, just not one on the list: almost always the owner, so say how to fix it.
    if (forwarder) return { ok: false, reason: 'not_listed', unlisted: forwarder };
  }
  // Provably from this address (signed by its own domain), just not one on the list.
  if (from && signedBy(fromDomain)) return { ok: false, reason: 'not_listed', unlisted: from };
  return { ok: false, reason: 'not_from_owner' };
}

/** HTML email as plain text, near enough to read and search. */
function htmlText(html: string) {
  return html.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const cleanSubject = (s: string) => s.replace(/^\s*((fwd?|fw|tr|wg|rv)\s*:\s*)+/i, '').trim() || 'Email';

export type Delivery = { rcpt: string; mailFrom: string; raw: Buffer };
export type Outcome = { accepted: true; documents: number } | { accepted: false; code: string; message: string };

export async function receiveEmail(d: Delivery): Promise<Outcome> {
  const n = (await getNode()) as NodeDoc & { emailIn?: EmailInState };
  const address = emailAddress(n);
  const no = (code: string, message: string): Outcome => ({ accepted: false, code, message });
  if (!address) return no('no_address', 'This Little Dipper doesn’t take email.');
  if (lower(d.rcpt) !== address) return no('wrong_address', 'That address isn’t this Little Dipper’s.');
  if (d.raw.length > EMAIL_MAX_BYTES) return no('too_large', 'That email is too big (15 MB at most).');
  const s = n.emailIn ?? {};
  const day = new Date().toISOString().slice(0, 10);
  const today = s.day === day ? s.today ?? 0 : 0;
  if (today >= DAILY_CAP) return no('daily_limit', 'This Little Dipper has had all the email it takes today.');

  const mail = await PostalMime.parse(d.raw);
  const verdict = await checkSender(d.raw, d.mailFrom, await ownerEmails(), mail.from?.address ?? '');
  if (!verdict.ok) {
    return verdict.unlisted
      ? no('not_listed', `${verdict.unlisted} isn’t on this Little Dipper’s list. If it’s yours, add it in Settings → Hosting → Email in, then forward again.`)
      : no('not_from_owner', 'This Little Dipper only takes email its owner forwards.');
  }

  const at = new Date().toISOString();
  const text = (mail.text?.trim() || (mail.html ? htmlText(mail.html) : '')).slice(0, 150_000);
  const save = (patch: EmailInState) => ctx.store.update('nodes', n._id, { emailIn: { ...s, day, today: today + 1, ...patch } });

  if (verdict.how === 'gmail_confirm') {
    const body = `${text}\n${mail.html ?? ''}`;
    const url = body.match(/https:\/\/mail-settings\.google\.com\/mail\/vf-[^\s"'<>]+/)?.[0] ?? null;
    const code = text.match(/confirmation code:?\s*(\d{6,12})/i)?.[1] ?? null;
    await save({ confirm: { url, code, at } });
    await audit({ actor: systemActor, action: 'email.gmail_confirm', resource: `nodes/${n._id}`, text: 'Gmail asked to confirm forwarding to your Little Dipper. Confirm it from Home.', tone: 'system' });
    return { accepted: true, documents: 0 };
  }

  const subject = cleanSubject(mail.subject ?? '');
  const sent = mail.date ? new Date(mail.date) : new Date();
  const original = mail.from?.address ? `${mail.from.name ? `${mail.from.name} <${mail.from.address}>` : mail.from.address}` : '';
  const about = [
    `${verdict.how === 'auto_forwarded' ? 'Forwarded automatically by' : 'Emailed in by'} ${verdict.by}`,
    original && lower(mail.from?.address) !== verdict.by ? `Originally from ${original}` : '',
    `Subject: ${mail.subject ?? ''}`,
    `Sent ${(Number.isNaN(sent.getTime()) ? new Date(at) : sent).toUTCString().replace('GMT', 'UTC')}`,
  ].filter(Boolean).join('\n');
  const date = Number.isNaN(sent.getTime()) ? at.slice(0, 10) : sent.toISOString().slice(0, 10);

  const made: string[] = [];
  const file = async (name: string, type: string, data: Buffer, title: string) => {
    const page = await saveFile(name, type, data, FROM_EMAIL);
    const doc = await createDocument({ title, status: 'inbox', date, links: [], page, from: FROM_EMAIL });
    await ctx.store.update('documents', doc._id, { notes: `${about}\n\n${text}`.slice(0, 10_000), text: checkText(text) });
    made.push(doc.title);
  };
  const files = (mail.attachments ?? []).filter((a) => FILE_TYPES.includes(lower(a.mimeType)) && lower(a.mimeType) !== 'text/vcard').slice(0, MAX_ATTACHMENTS);
  for (const a of files) {
    const data = Buffer.from(a.content as ArrayBuffer);
    if (!data.length || data.length > MAX_FILE_BYTES) continue;
    const name = a.filename || `${subject}.${lower(a.mimeType).split('/')[1]}`;
    try { await file(name, lower(a.mimeType), data, files.length === 1 ? subject : name.replace(/\.\w+$/, '')); } catch { /* not what it says it is: skipped */ }
  }
  // No attachment worth keeping: the email itself, as a PDF of its text.
  if (!made.length) await file(`${subject}.pdf`, 'application/pdf', textPdf(subject, `${about}\n\n${text || '(This email had no text.)'}`), subject);

  await save({ lastAt: at, count: (s.count ?? 0) + 1 });
  await audit({
    actor: systemActor, action: 'email.received', resource: `nodes/${n._id}`, tone: 'system',
    text: `An email you ${verdict.how === 'auto_forwarded' ? 'had Gmail forward' : 'forwarded'} was filed in Documents: ${made.length === 1 ? made[0] : `${made.length} documents from “${subject}”`}`,
  });
  return { accepted: true, documents: made.length };
}

/** The owner confirmed Gmail forwarding (or doesn't need to): stop showing it on Home. */
export async function clearGmailConfirm() {
  const n = (await getNode()) as NodeDoc & { emailIn?: EmailInState };
  await ctx.store.update('nodes', n._id, { emailIn: { ...(n.emailIn ?? {}), confirm: null } });
}
