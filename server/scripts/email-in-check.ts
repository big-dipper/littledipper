/**
 * Email in: who gets through (src/emailIn.ts checkSender). Signs test emails with throwaway keys for made-up domains,
 * answers DNS for them, and checks the owner gets in and forgeries don't. Run: npx tsx scripts/email-in-check.ts
 */
import crypto from 'node:crypto';
import { authenticate } from 'mailauth';
// @ts-expect-error deep import without its own types entry
import { dkimSign } from 'mailauth/lib/dkim/sign';
import { checkSender } from '../src/emailIn.js';

const keys = new Map<string, { privateKey: string; txt: string }>();
const keyFor = (domain: string) => {
  if (!keys.has(domain)) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    keys.set(domain, { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), txt: `v=DKIM1; k=rsa; p=${pub}` });
  }
  return keys.get(domain)!;
};
const resolver = async (name: string, rr: string) => {
  const m = name.match(/^s1\._domainkey\.(.+)$/);
  if (rr === 'TXT' && m && keys.has(m[1])) return [[keys.get(m[1])!.txt]];
  throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
};
const sign = async (msg: string, domain: string) => {
  const r = await dkimSign(msg, { signatureData: [{ signingDomain: domain, selector: 's1', privateKey: keyFor(domain).privateKey }] });
  return r.signatures + msg;
};
const mail = (from: string, subject: string, extra = '') => `From: ${from}\r\nTo: jane@mylittledipper.org\r\nSubject: ${subject}\r\nDate: Tue, 22 Dec 2026 10:00:00 +0000\r\nMessage-ID: <${crypto.randomUUID()}@test>\r\n${extra}Content-Type: text/plain\r\n\r\nYour bill is $42.\r\n`;

const owners = ['jane@mail.test', 'jane@gmail.test'];
const fromOf = (m: string) => m.match(/^From:\s*(.+)$/m)![1].trim();
let failed = 0;
const expect = async (label: string, raw: string, envelope: string, want: string) => {
  const v = await checkSender(Buffer.from(raw), envelope, owners, fromOf(raw), resolver);
  const got = v.ok ? v.how : v.reason;
  if (got !== want) failed++;
  console.log(`${got === want ? '✓' : '✗'} ${label}: ${got}${got === want ? '' : ` (wanted ${want})`}`);
};

// 1. The owner forwards by hand: signed by their own provider.
await expect('owner forwards by hand', await sign(mail('jane@mail.test', 'Fwd: Your bill'), 'mail.test'), 'jane@mail.test', 'forwarded');
// Someone puts the owner's address in From without being able to sign for it.
await expect('forged From, no signature', mail('jane@mail.test', 'Fwd: Your bill'), 'jane@mail.test', 'not_from_owner');
await expect('forged From, signed by another domain', await sign(mail('jane@mail.test', 'Fwd: bill'), 'evil.test'), 'x@evil.test', 'not_from_owner');
// A real address that isn't on the list (the owner's other account, usually): told how to fix it.
await expect('signed, but not on the list', await sign(mail('jane@other.test', 'Fwd: bill'), 'other.test'), 'jane@other.test', 'not_listed');
// A stranger, properly signed.
await expect('stranger', await sign(mail('someone@evil.test', 'Hello'), 'evil.test'), 'someone@evil.test', 'not_listed');

// 2. Gmail forwards automatically: the bill keeps its sender (utility.test); Google adds who it forwarded for and seals.
const google = keyFor('google.com');
const gmailForward = async (forFor: string) => {
  const bill = await sign(mail('billing@utility.test', 'Your December bill'), 'utility.test');
  const withFwd = `X-Forwarded-To: jane@mylittledipper.org\r\nX-Forwarded-For: ${forFor} jane@mylittledipper.org\r\n${bill}`;
  const { headers } = await authenticate(withFwd, { resolver: resolver as never, sender: 'billing@utility.test', mta: 'mx.google.com', disableBimi: true, seal: { signingDomain: 'google.com', selector: 's1', privateKey: google.privateKey } });
  return headers + withFwd;
};
await expect('Gmail filter, the owner’s account', await gmailForward('jane@gmail.test'), 'jane+caf_=jane=mylittledipper.org@gmail.test', 'auto_forwarded');
await expect('Gmail filter, someone else’s account', await gmailForward('mallory@gmail.test'), 'mallory+caf_=jane=mylittledipper.org@gmail.test', 'not_listed');
// A stranger fakes Gmail's forwarding marks without Google's seal.
const fake = `X-Forwarded-For: jane@gmail.test jane@mylittledipper.org\r\n${await sign(mail('billing@utility.test', 'Bill'), 'utility.test')}`;
await expect('fake Gmail marks, no seal (turned away; names the bill’s own sender)', fake, 'jane+caf_=jane=mylittledipper.org@gmail.test', 'not_listed');

// 3. Gmail's confirmation email.
await expect('Gmail confirmation', await sign(mail('forwarding-noreply@google.com', 'Gmail Forwarding Confirmation'), 'google.com'), 'forwarding-noreply@google.com', 'gmail_confirm');
await expect('fake Gmail confirmation', await sign(mail('forwarding-noreply@google.com', 'Gmail Forwarding Confirmation'), 'evil.test'), 'x@evil.test', 'not_from_owner');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
