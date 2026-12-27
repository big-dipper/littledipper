/**
 * End-to-end smoke test: two Little Dippers on localhost, claimed with a software
 * passkey, then connected through an invite link, sharing fields both ways.
 *
 *   npx tsx scripts/smoke.ts            (starts two servers on 4201/4202 in a temp dir)
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { b64u, SoftKey } from './softkey.js';

// ── tiny client with a cookie jar ───────────────────────────────────────
class Client {
  jar = new Map<string, string>();
  constructor(public base: string) {}
  async call<T = any>(method: string, p: string, body?: unknown, expect = [200, 201, 202]): Promise<T> {
    const res = await fetch(this.base + p, {
      method,
      headers: { origin: this.base, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';'); const [k, v] = kv.split('=');
      if (v) this.jar.set(k, v); else this.jar.delete(k);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!expect.includes(res.status)) throw new Error(`${method} ${p} → ${res.status} ${text}`);
    return data;
  }
}

function startNode(port: number, dir: string, extra: Record<string, string> = {}): Promise<{ proc: ChildProcess; claimUrl: string }> {
  return new Promise((resolve, reject) => {
    // Node itself, not npx: killing an npx wrapper leaves the server running on Linux.
    const proc = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, PORT: String(port), LD_DATA_DIR: dir, LOG_LEVEL: 'warn', LD_PUBLIC_URL: `http://localhost:${port}`, LD_RETRY_BASE_MS: '300', LD_BIG_DIPPER_URL: 'off', ...extra } });
    let claimUrl = '';
    proc.stdout!.on('data', (d: Buffer) => {
      const s = d.toString();
      const m = s.match(/Claim this node: (\S+)/);
      if (m) claimUrl = m[1];
      if (s.includes('Answering at')) resolve({ proc, claimUrl });
    });
    proc.stderr!.on('data', (d: Buffer) => process.stderr.write(d));
    proc.on('exit', (code) => reject(new Error(`server ${port} exited ${code}`)));
  });
}

async function claim(c: Client, claimUrl: string, name: string, key: SoftKey) {
  await c.call('POST', '/api/node/claim', { token: new URL(claimUrl).searchParams.get('token') });
  await c.call('POST', '/api/owner', { displayName: name });
  const reg = await c.call('POST', '/api/auth/passkeys/register/options', {});
  await c.call('POST', '/api/auth/passkeys/register', { challengeId: reg.challengeId, response: key.register(reg.options, c.base), label: 'Soft key' });
  const { codes } = await c.call('POST', '/api/auth/recovery-codes', {});
  await c.call('POST', '/api/node/claim/complete', {});
  return codes as string[];
}

const ok = (cond: unknown, msg: string) => { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ✓ ' + msg); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run the little-dipper CLI against a data directory; returns stdout, or throws with stderr. */
function cli(dir: string, args: string[], input = '') {
  return execFileSync('npx', ['tsx', 'src/cli.ts', ...args], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, LD_DATA_DIR: dir }, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

/** How many records a node's database holds (read-only, safe while it runs). */
const countRecords = (dir: string) => { const db = new Database(path.join(dir, 'little-dipper.db'), { readonly: true }); const n = (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n; db.close(); return n; };

/** Turn a stopped node's SQLite database back into the JSON store.json nodes had before SQLite. */
function toJsonStore(dir: string) {
  const file = path.join(dir, 'little-dipper.db');
  const db = new Database(file);
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  const data = Object.fromEntries(tables.map((t) => [t, Object.fromEntries((db.prepare(`SELECT _id, doc FROM "${t}"`).all() as { _id: string; doc: string }[]).map((r) => [r._id, JSON.parse(r.doc)]))]));
  db.close();
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) unlinkSync(f);
  writeFileSync(path.join(dir, 'store.json'), JSON.stringify(data));
  return Object.values(data).reduce((n, docs) => n + Object.keys(docs).length, 0);
}

async function main() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ld-smoke-'));
  const [A, firstB] = await Promise.all([startNode(4201, path.join(tmp, 'a'), { LD_BIG_DIPPER_URL: 'http://localhost:4202' }), startNode(4202, path.join(tmp, 'b'))]);
  let B = firstB; // restarted mid-test to check offline delivery
  const extra: ChildProcess[] = []; // nodes started later in the run, stopped even if a check fails
  const a = new Client('http://localhost:4201'), b = new Client('http://localhost:4202');
  const ka = new SoftKey(), kb = new SoftKey();
  try {
    console.log('claim');
    const codesA = await claim(a, A.claimUrl, 'Maya Lindqvist', ka);
    await claim(b, B.claimUrl, 'Theo Nakamura', kb);
    ok((await a.call('GET', '/api/node/status')).claimed, 'A is claimed');
    await a.call('POST', '/api/node/claim', { token: new URL(A.claimUrl).searchParams.get('token') }, [401]);
    ok(true, 'claim link no longer works');

    console.log('sign-in');
    await a.call('POST', '/api/auth/logout', {});
    await a.call('GET', '/api/owner', undefined, [401]);
    const lo = await a.call('POST', '/api/auth/passkeys/options', {});
    await a.call('POST', '/api/auth/passkeys/verify', { challengeId: lo.challengeId, response: ka.assert(lo.options, a.base) });
    ok((await a.call('GET', '/api/owner')).name === 'Maya Lindqvist', 'passkey sign-in works');
    const r = new Client(a.base);
    ok((await r.call('POST', '/api/auth/recovery', { code: codesA[0].toLowerCase() })).codesLeft === 7, 'recovery code sign-in works');
    await new Client(a.base).call('POST', '/api/auth/recovery', { code: codesA[0] }, [401]);
    ok(true, 'used recovery code is rejected');

    console.log('my data');
    await a.call('POST', '/api/data/contact_methods', { data: { kind: 'phone', label: 'Mobile', value: '+1 (503) 555-0148', primary: true } });
    await a.call('POST', '/api/data/residences', { data: { street1: '2214 SE Ankeny St', city: 'Portland', region: 'OR', postalCode: '97214', country: 'us', ownership: 'rent' }, validFrom: '2019-06' });
    // The profile is worked out from categories; nothing is stored on it.
    const line = async (key: string) => (await a.call('GET', '/api/profile')).items.find((l: any) => l.key === key);
    ok((await line('preferred_name'))?.value === 'Maya Lindqvist' && !(await line('email')), 'the name from setup becomes your first entry; setup asks for no email');
    await a.call('POST', '/api/data/contact_methods', { data: { kind: 'email', value: 'maya@example.com', primary: true } });
    ok((await line('phone'))?.value === '(503) 555-0148', 'a phone is stored in E.164 and shown in a friendly form');
    const acct = await a.call('GET', '/api/owner');
    ok(acct.name === 'Maya Lindqvist' && acct.email === 'maya@example.com', 'the account name and email are worked out from Names and Contact methods');
    await a.call('PATCH', '/api/owner', { name: 'Someone' }, [400]);
    ok(true, 'the account name can’t be set directly: it comes from Names');
    const goBy = (await a.call('GET', '/api/data/names')).items.find((n: any) => n.data.kind === 'preferred');
    await a.call('PATCH', `/api/data/names/${goBy.id}`, { data: { kind: 'preferred', full: 'Maya Lindqvist', alsoLegal: true } });
    ok((await line('legal_name'))?.value === 'Maya Lindqvist' && (await line('legal_name'))?.sensitivity === 'sensitive' && (await line('preferred_name'))?.sensitivity === 'standard', 'the name you go by can also be your legal name: one entry, two lines, the legal one sensitive');
    await a.call('PATCH', `/api/data/names/${goBy.id}`, { data: { kind: 'preferred', full: 'Maya Lindqvist', alsoLegal: false } });
    ok(!(await line('legal_name'))?.value, 'unchecked, there is no legal name until you add one');
    const legalName = await a.call('POST', '/api/data/names', { data: { kind: 'legal', full: 'Maya Elin Lindqvist', reason: 'birth' }, validFrom: '1984' });
    ok((await line('legal_name'))?.value === 'Maya Elin Lindqvist' && (await line('legal_name'))?.sensitivity === 'sensitive' && (await line('preferred_name'))?.sensitivity === 'standard', 'legal and preferred names are lines of their own, each as sensitive as its entry');
    ok(!(await line('birth_name')), 'no birth-name line while it’s still your legal name');
    await a.call('POST', '/api/data/birth', { data: { date: '1984-03-09', time: '06:42:17', timeZone: 'America/Chicago', city: 'Peoria', region: 'Illinois', country: 'US' } });
    ok((await line('born'))?.value.includes('6:42 am') && (await line('born'))?.value.includes('Peoria, Illinois, United States'), 'birth shows the time as people say it (6:42 am) and the place');
    await a.call('POST', '/api/data/birth', { data: { date: '1990-01-01' } }, [400]);
    await a.call('POST', '/api/data/birth', { data: { date: '1984-03-09', time: '6:42pm' } }, [400]);
    ok(true, 'there is one birth entry, and the time is checked');
    await a.call('POST', '/api/data/citizenship', { data: { country: 'US', status: 'citizen', acquiredBy: 'birth' }, validFrom: '1984' });
    await a.call('POST', '/api/data/citizenship', { data: { country: 'CA', status: 'permanent_resident' }, validFrom: '2020' });
    ok((await line('citizenship'))?.value === 'United States' && (await line('residency'))?.value === 'Canada: permanent resident' && !(await line('nationality')), 'citizenship and residency are separate lines, never merged');
    ok((await line('lives_in'))?.value === 'Portland, OR, United States' && (await line('lives_in'))?.sensitivity === 'standard' && (await line('address'))?.sensitivity === 'sensitive', 'where you live is standard; the street address is sensitive');
    await a.call('PATCH', `/api/data/names/${legalName.id}`, { sensitivity: 'secret' });
    ok((await line('legal_name'))?.sensitivity === 'secret', 'making an entry secret makes its profile line secret');
    await a.call('PUT', '/api/public-profile', { fieldKeys: ['legal_name'] }, [400]);
    ok(true, 'a secret line can never be public');
    await a.call('PATCH', `/api/data/names/${legalName.id}`, { sensitivity: null });
    await a.call('PUT', '/api/public-profile', { headline: 'Ceramicist in Portland', fieldKeys: ['preferred_name', 'email'] });
    const pub = await new Client(a.base).call('GET', '/public/profile');
    ok(pub.fields.length === 2 && pub.headline.startsWith('Ceramicist'), 'public profile shows chosen fields');

    console.log('parties');
    const acme = await a.call('POST', '/api/parties', { type: 'organisation', name: 'Acme Corp', methods: [{ kind: 'website', value: 'acme.example' }, { kind: 'phone', value: '(503) 555-0100', label: 'Main' }] });
    ok(acme.methods[0].value === 'https://acme.example/' && acme.methods[1].value === '+15035550100', 'contact methods are checked and stored in a standard form (phone in E.164)');
    await a.call('POST', '/api/parties', { type: 'person', name: 'X', methods: [{ kind: 'phone', value: '020 7946 0958' }] }, [400]);
    // An organisation's details can say what they're for (where to cancel, its terms); a subscription points to it.
    const stream = await a.call('POST', '/api/parties', { type: 'organisation', name: 'Streamly', methods: [{ kind: 'website', value: 'streamly.example/cancel', purpose: 'cancel' }] });
    ok(stream.methods[0].purpose === 'cancel', 'an organisation’s detail keeps what it’s for (manage or cancel)');
    await a.call('POST', '/api/parties', { type: 'organisation', name: 'X', methods: [{ kind: 'website', value: 'x.example', purpose: 'refunds' }] }, [400]);
    ok(true, 'an unknown purpose is refused');
    const sub = await a.call('POST', '/api/data/subscriptions', { data: { provider: stream.id, plan: 'Basic', price: { amount: 9.99, currency: 'USD', period: 'month' }, billedThrough: 'apple' } });
    const rcpt = await a.call('POST', '/api/data/receipts', { data: { merchant: stream.id, category: 'subscriptions', subscription: sub.id } });
    const tx = await a.call('POST', '/api/data/transactions', { data: { date: '2026-11-01', direction: 'out', amount: { amount: 9.99, currency: 'USD' }, counterparty: stream.id, category: 'subscriptions', entry: sub.id } });
    ok(rcpt.data.subscription === sub.id && tx.data.entry === sub.id, 'a receipt and a charge both point to their subscription');
    // A loan's payment and a policy's next payment live on their own entries (the subscriptions page reads them there).
    const loan = await a.call('POST', '/api/data/financial_accounts', { data: { kind: 'loan', institution: stream.id, payment: { amount: 412.37, currency: 'USD' }, nextPayment: '2026-12-15', autopay: true } });
    ok(loan.data.payment.period === 'month', 'a loan payment is monthly unless it says otherwise');
    await a.call('POST', '/api/data/financial_accounts', { data: { kind: 'checking', institution: stream.id, payment: { amount: 5, currency: 'USD', period: 'month' } } }, [400]);
    ok(true, 'a checking account can’t have a loan payment');
    await a.call('DELETE', `/api/data/financial_accounts/${loan.id}`);
    ok((await a.call('GET', `/api/parties/${stream.id}`)).usedBy.some((u: { domain: string; part: string }) => u.domain === 'subscriptions' && u.part === 'provider'), 'the provider’s page knows it bills you');
    for (const id of [tx.id, rcpt.id, sub.id]) await a.call('DELETE', `/api/data/${id === sub.id ? 'subscriptions' : id === tx.id ? 'transactions' : 'receipts'}/${id}`);
    await a.call('DELETE', `/api/parties/${stream.id}`);
    ok(true, 'a number outside North America needs its country code');
    await a.call('POST', '/api/parties', { type: 'robot', name: 'X' }, [400]);
    ok(true, 'a party is a person or an organisation');
    const ana = await a.call('POST', '/api/parties', { type: 'person', name: 'Ana Ruiz', affiliations: [{ party: acme.id, role: 'Engineering manager' }], methods: [{ kind: 'email', value: 'ana@ACME.example', primary: true }, { kind: 'email', value: 'ana.r@example.com', primary: true }] });
    ok(ana.affiliations[0].party === acme.id && ana.methods.filter((m: any) => m.primary).length === 1 && ana.methods[0].value === 'ana@acme.example', 'a person can work at an organisation; one primary per kind; email domains lower-cased');
    await a.call('PATCH', `/api/parties/${acme.id}`, { affiliations: [{ party: ana.id, role: 'x' }] }, [400]);
    ok(true, 'an affiliation points to an organisation, not a person');
    const boss = await a.call('POST', '/api/data/employment', { data: { employer: acme.id, title: 'Engineer', supervisor: ana.id }, validFrom: '2018-01', validTo: '2019-06' });
    const anaDetail = await a.call('GET', `/api/parties/${ana.id}`);
    ok(anaDetail.usedBy.length === 1 && anaDetail.usedBy[0].recordId === boss.id, 'a party shows the entries that point to it');
    const inUseBody = await a.call('DELETE', `/api/parties/${ana.id}`, undefined, [409]);
    ok(inUseBody.code === 'in_use' && inUseBody.usedBy.length === 1, 'deleting a party that entries point to says so first');
    await a.call('DELETE', `/api/parties/${ana.id}?confirm=true`);
    const bossAfter = await a.call('GET', `/api/data/employment/${boss.id}`);
    ok(!('supervisor' in bossAfter.data) && bossAfter.data.employer === acme.id && boss.title === 'Engineer at Acme Corp', 'confirmed: the entry no longer points to them, nothing dangles (and titles show party names)');
    await a.call('DELETE', `/api/data/employment/${boss.id}`);
    await a.call('DELETE', `/api/parties/${acme.id}`);

    console.log('connections');
    ok((await a.call('POST', '/api/federation/lookup', { address: 'localhost:4202' })).acceptsRequests === true, 'a new Little Dipper accepts requests by address');
    await b.call('PUT', '/api/public-profile', { connectRequests: 'fof' }, [400]);
    await b.call('PUT', '/api/public-profile', { connectButton: true });
    const pubOpen = await (await fetch('http://localhost:4202/public/profile')).json();
    ok(pubOpen.connectButton === true && pubOpen.connectRequests === undefined, 'the Connect button is its own setting');
    ok(pubOpen.madeWith === true, 'the “Made with Little Dipper” line is on by default');
    await b.call('PUT', '/api/public-profile', { madeWith: false });
    ok((await (await fetch('http://localhost:4202/public/profile')).json()).madeWith === false, 'one switch turns it off');
    await b.call('PUT', '/api/public-profile', { madeWith: true });
    await b.call('PUT', '/api/public-profile', { connectRequests: 'off' });
    ok((await a.call('POST', '/api/federation/lookup', { address: 'localhost:4202' })).acceptsRequests === false, 'invite-only: the lookup says so before you write anything');
    ok((await (await fetch('http://localhost:4202/public/profile')).json()).connectButton === false, 'invite-only hides the Connect button even when it’s on');
    await a.call('POST', '/api/federation/requests', { address: 'localhost:4202' }, [403]);
    ok(true, 'stranger request refused while B has connect requests off');
    const inv = await b.call('POST', '/api/federation/invites', { expiresIn: '7d' });
    const look = await a.call('POST', '/api/federation/lookup', { address: inv.url });
    ok(look.displayName === 'Theo Nakamura' && look.viaInvite, 'lookup via invite link finds Theo');
    const sent = await a.call('POST', '/api/federation/requests', { address: inv.url, offeredFields: ['address'], note: 'Hi Theo' });
    ok(sent.delivered, 'request delivered');
    const inB = (await b.call('GET', '/api/federation/requests?status=pending&direction=in')).items;
    ok(inB.length === 1 && inB[0].inviteId, 'B sees the invite request');
    const reqParty = await b.call('GET', `/api/parties/${inB[0].contactId}`);
    ok(reqParty.request.offeredDetails.some((d: any) => d.label === 'Name' && d.value === 'Maya Lindqvist')
      && reqParty.request.offeredDetails.some((d: any) => d.label === 'Little Dipper' && d.value.endsWith(` · ${inB[0].fromNodeId}`) && d.value.startsWith('localhost:'))
      && reqParty.request.offeredDetails.some((d: any) => d.label === 'Home address' && d.value.includes('Ankeny')), 'the request shows what Maya offers, with the values');
    await a.call('POST', '/api/federation/requests', { address: inv.url }, [409]);
    const reuse = await new Client(b.base).call('GET', `/public/invites/${inv.url.split('invite=')[1]}`);
    ok(!reuse.valid, 'invite is single use');

    const acc = await b.call('POST', `/api/federation/requests/${inB[0]._id}/accept`, {});
    ok(acc.status === 'active', 'B accepted');
    await sleep(700);
    const cA = (await a.call('GET', '/api/parties')).items[0];
    ok(cA.status === 'active', 'A sees the connection as active');
    const detA = await a.call('GET', `/api/parties/${cA.id}?sync=1`);
    ok(detA.sharedIn.some((f: any) => f.key === 'preferred_name' && f.value === 'Theo Nakamura'), "A reads Theo's basic profile");
    const cB = (await b.call('GET', '/api/parties')).items[0];
    let detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(detB.sharedIn.some((f: any) => f.key === 'address'), 'B reads the sensitive field A offered');
    ok(!detB.sharedIn.some((f: any) => f.key === 'legal_name'), "B doesn't get A's legal name: it's sensitive, not in the basic profile");

    await a.call('PUT', `/api/parties/${cA.id}/share`, { lines: { legal_name: true } });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(detB.sharedIn.some((f: any) => f.key === 'legal_name' && f.value === 'Maya Elin Lindqvist'), 'B reads the legal name once it’s shared with them');
    await a.call('PATCH', `/api/data/names/${legalName.id}`, { sensitivity: 'secret' });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(!detB.sharedIn.some((f: any) => f.key === 'legal_name'), 'once the entry is secret, the line stops leaving');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { lines: { legal_name: true } }, [400]);
    ok(true, 'and a secret line can’t be granted');
    await a.call('PATCH', `/api/data/names/${legalName.id}`, { sensitivity: null });
    await a.call('PUT', `/api/parties/${cA.id}/share`, { basic: false, lines: { legal_name: false, address: false } });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(detB.sharedIn.length === 0, 'turning sharing off removes it on the next read');
    const audit = (await a.call('GET', '/api/audit?limit=50')).items;
    ok(audit.some((e: any) => e.action === 'field.read'), "A's audit log records B's reads");

    // Suggestions per relationship: what "Who is Theo to you?" pre-ticks. Editable; never applied on their own.
    const sugg = await a.call('GET', '/api/profile/suggestions');
    ok(sugg.suggestions.friend.includes('phone') && sugg.suggestions.business.includes('legal_name') && sugg.relations.includes('business'), 'each relationship suggests a few extras (friends: your mobile; a business: your legal name)');
    await a.call('PUT', '/api/profile/suggestions', { relation: 'friend', items: ['phone', 'category:residences:current'] });
    ok((await a.call('GET', '/api/profile/suggestions')).suggestions.friend.join() === 'phone,category:residences:current', 'and you edit them');
    await a.call('PUT', '/api/profile/suggestions', { relation: 'friend', items: ['nope'] }, [400]);
    // The basic profile is a list you edit; your Little Dipper is always on it.
    const basicNow = await a.call('GET', '/api/profile/basic');
    ok(basicNow.lines.join() === 'little_dipper,preferred_name,lives_in,email', 'the basic profile starts as your Little Dipper, preferred name, where you live and email');
    await a.call('PUT', '/api/profile/basic', { lines: ['preferred_name', 'phone'] });
    await a.call('PUT', `/api/parties/${cA.id}/share`, { basic: true });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(detB.sharedIn.some((f: any) => f.key === 'phone') && !detB.sharedIn.some((f: any) => f.key === 'email') && detB.sharedIn.some((f: any) => f.key === 'little_dipper' && f.value.includes('ldn_')), 'editing the basic profile changes what connections get; the Little Dipper line stays');
    await a.call('PUT', '/api/profile/basic', { lines: ['legal_name', 'nope'] }, [400]);
    await a.call('PUT', '/api/profile/basic', { lines: ['preferred_name', 'lives_in', 'email'] });
    // One entry shared on its own, without its category.
    const kyoto = (await a.call('GET', '/api/data/residences')).items[0];
    await a.call('PUT', `/api/parties/${cA.id}/share`, { entries: { [kyoto.id]: true } });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    const oneJob = detB.sharedDomains.find((d: any) => d.domain === 'residences');
    ok(oneJob?.records.length === 1 && oneJob.records[0].id === kyoto.id, 'a single entry can be shared without its whole category');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { entries: { [kyoto.id]: false } });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(!detB.sharedDomains.some((d: any) => d.domain === 'residences'), 'and unshared again');
    // Reads between nodes are signed with each node's identity key: no stored secret, nothing to rotate.
    ok((await fetch(`${a.base}/peer/profile`)).status === 401, 'an unsigned read gets nothing');
    const forged = Buffer.from(JSON.stringify({ payload: { type: 'read', path: '/peer/profile', from: 'ldn_nobody', ts: Date.now(), nonce: 'x' }, signature: 'nope' })).toString('base64url');
    ok((await fetch(`${a.base}/peer/profile`, { headers: { 'x-ld-signed': forged } })).status === 401, 'a read signed by no one we know gets nothing');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { basic: true });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(detB.sharedIn.length > 0 && !detB.syncError, 'signed reads between connected nodes work');

    console.log('domains');
    // Entries point to people and organisations, never typed names: one party per name, made on first use.
    const orgIds = new Map<string, string>();
    const org = async (name: string, type = 'organisation') => {
      if (!orgIds.has(name)) orgIds.set(name, (await a.call('POST', '/api/parties', { type, name })).id);
      return orgIds.get(name)!;
    };
    const cat = (await a.call('GET', '/api/catalog')).domains;
    ok(cat.length >= 20 && cat.some((d: any) => d.id === 'employment' && d.endpoint === '/api/data/employment'), `catalog lists ${cat.length} domains`);
    await a.call('GET', '/api/data/messages', undefined, [404]);
    ok(true, 'fixed routes are not domains under /data');
    // Residences feed the derived profile fields
    const res = (await a.call('GET', '/api/data/residences')).items[0];
    await a.call('POST', '/api/data/residences', { data: { street1: '12 Kungsgatan', city: 'Stockholm', country: 'SE' }, validFrom: '2012-01', validTo: '2019-05' });
    const prof = (await a.call('GET', '/api/profile')).items;
    ok(prof.find((f: any) => f.key === 'address').value.startsWith('2214 SE Ankeny St, Portland, OR 97214') && prof.find((f: any) => f.key === 'lives_in').value === 'Portland, OR, United States', 'the current residence, not the past one, is where you live');
    const cur = (await a.call('GET', '/api/data/residences?current=true')).items;
    ok(cur.length === 1 && cur[0].id === res.id && cur[0].title === '2214 SE Ankeny St, Portland', 'current=true returns the current residence');
    await a.call('POST', '/api/data/residences', { data: { street1: 'x' } }, [400]);
    await a.call('POST', '/api/data/residences', { data: { street1: 'x', city: 'y', country: 'US', nope: 1 } }, [400]);
    await a.call('POST', '/api/data/residences', { data: { street1: 'x', city: 'y', country: 'US' }, validFrom: '2020-01', validTo: '2019-01' }, [400]);
    await a.call('POST', '/api/data/financial_accounts', { data: { kind: 'checking', institution: 'Harbor CU' } }, [400]);
    ok(true, 'validation: required parts, unknown parts, date order, and an institution is a party, never a typed name');
    // Employment with secret pay
    const job = await a.call('POST', '/api/data/employment', { data: { employer: await org('Alder Studio'), title: 'Product designer', location: { city: 'Portland', country: 'US' }, currentPay: { amount: 120000, currency: 'usd', period: 'year' }, employeeId: 'AS-0042' }, validFrom: '2021-03' });
    await a.call('POST', '/api/data/employment', { data: { employer: await org('Kiln Co'), title: 'Ceramicist' }, validFrom: '2016-01', validTo: '2021-02' });
    await a.call('POST', '/api/data/employment', { data: { employer: await org('Alder Studio'), title: 'x', currentPay: { amount: 1, currency: 'USD' } } }, [400]);
    ok(true, 'pay says per what (hour, year…)');
    ok(job.title === 'Product designer at Alder Studio' && job.masked.includes('currentPay') && job.data.employeeId.startsWith('••••'), 'secret parts are masked');
    const rev = await a.call('POST', `/api/data/employment/${job.id}/reveal`, {});
    ok(rev.data.currentPay.amount === 120000 && rev.data.employeeId === 'AS-0042', 'reveal decrypts secret parts');
    const upd = await a.call('PATCH', `/api/data/employment/${job.id}`, { data: { title: 'Design lead', department: 'Product' } });
    const rev2 = await a.call('POST', `/api/data/employment/${job.id}/reveal`, {});
    ok(upd.title === 'Design lead at Alder Studio' && rev2.data.employeeId === 'AS-0042', 'patch keeps untouched secret parts');
    await a.call('POST', '/api/data/ids', { data: { kind: 'passport', number: 'P1234567', issuer: 'US', expires: '2031-04' } });
    const tl = (await a.call('GET', '/api/timeline')).items;
    ok(tl.length >= 4 && tl[0].validFrom >= tl[tl.length - 1].validFrom, `timeline merges ${tl.length} dated records`);
    // Custom domain
    const wine = await a.call('POST', '/api/catalog', { label: 'Wine cellar', parts: [{ label: 'Wine', type: 'text', required: true }, { label: 'Vintage', type: 'number' }], dated: false });
    await a.call('POST', `/api/data/${wine.id}`, { data: { Wine: 'Willamette Pinot', Vintage: 2018 } });
    ok(wine.id === 'x_wine_cellar' && (await a.call('GET', `/api/data/${wine.id}`)).items.length === 1, 'custom category works like a built-in one');
    const appts = await a.call('POST', '/api/catalog', { label: 'Appointments', parts: [{ label: 'What', type: 'text', required: true }, { label: 'When', type: 'datetime', required: true }], dated: false });
    const appt = await a.call('POST', `/api/data/${appts.id}`, { data: { What: 'Dentist', When: { at: '2026-11-04T09:30', tz: 'America/New_York' } } });
    ok(appt.data.When.at === '2026-11-04T09:30:00-05:00' && appt.data.When.tz === 'America/New_York', 'a datetime given as wall-clock time is stored with its offset');
    const summer = await a.call('POST', `/api/data/${appts.id}`, { data: { What: 'Picnic', When: { at: '2026-07-04T16:00:00Z', tz: 'America/New_York' } } });
    ok(summer.data.When.at === '2026-07-04T12:00:00-04:00', 'a UTC datetime is re-expressed in its zone, daylight saving included');
    const badZone = await fetch(`${a.base}/api/data/${appts.id}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: a.base, cookie: [...a.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ data: { What: 'x', When: { at: '2026-11-04T09:30', tz: 'Mars/Olympus' } } }) });
    ok(badZone.status === 400 && (await badZone.json()).code === 'invalid_value', 'an unknown time zone is refused with a clear code');
    const apptList = (await a.call('GET', `/api/data/${appts.id}`)).items;
    ok(apptList.length === 2 && apptList.some((r: any) => r.title.includes('Dentist')), 'datetime records list and read back');
    // Scoped app key
    const emp = await a.call('POST', '/api/keys', { name: 'Resume builder', scopes: ['employment:read'] });
    const auth = { headers: { authorization: `Bearer ${emp.secret}` } };
    ok((await fetch(a.base + '/api/data/employment', auth)).status === 200 && (await fetch(a.base + '/api/data/ids', auth)).status === 403, 'employment:read key reads jobs but not IDs');
    ok(job.updatedBy.type === 'owner' && job.updatedByLabel === 'You', 'a new record says the owner made it');
    const writer = await a.call('POST', '/api/keys', { name: 'Career assistant', scopes: ['employment:write'] });
    const edited = await fetch(`${a.base}/api/data/employment/${job.id}`, { method: 'PATCH', headers: { authorization: `Bearer ${writer.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ notes: 'Promoted in 2023' }) });
    const jobNow = await a.call('GET', `/api/data/employment/${job.id}`);
    ok(edited.status === 200 && jobNow.source.type === 'owner' && jobNow.updatedBy.type === 'app' && jobNow.updatedBy.id === writer.id && jobNow.updatedByLabel === 'Career assistant', "an app's edit to the owner's record is credited to the app, and the owner stays its creator");
    await a.call('PATCH', `/api/data/employment/${job.id}`, { notes: '' });
    ok((await a.call('GET', `/api/data/employment/${job.id}`)).updatedBy.type === 'owner', 'the owner editing it again takes the latest change back');
    const hist = (await a.call('GET', `/api/data/employment/${job.id}/history`)).items;
    ok(hist[0].action === 'update' && hist[0].byLabel === 'You' && hist[1].byLabel === 'Career assistant' && hist.at(-1).action === 'create' && hist[1].record.notes === 'Promoted in 2023', 'history lists every change, newest first, with who made it');
    ok(hist.every((h: any) => h.record.masked.includes('employeeId') && h.record.data.employeeId !== 'AS-0042'), 'secret parts stay masked in history');
    await a.call('POST', `/api/data/employment/${job.id}/history/${hist[1].version}/restore`);
    const restored = await a.call('GET', `/api/data/employment/${job.id}`);
    ok(restored.notes === 'Promoted in 2023' && restored.updatedBy.type === 'owner' && (await a.call('GET', `/api/data/employment/${job.id}/history`)).items[0].action === 'restore', 'restoring a version is a new change, and history keeps it');
    await a.call('PATCH', `/api/data/employment/${job.id}`, { notes: '' });
    const school = await a.call('POST', '/api/data/education', { data: { institution: await org('Night school') } });
    const gone = await a.call('DELETE', `/api/data/education/${school.id}`);
    const bin = (await a.call('GET', '/api/data/education/deleted')).items;
    ok(gone.restorableForDays === 30 && bin.length === 1 && bin[0].record.id === school.id, 'a deleted record is listed for 30 days');
    await a.call('POST', `/api/data/education/${school.id}/history/${bin[0].version}/restore`);
    ok((await a.call('GET', `/api/data/education/${school.id}`)).data.institution === await org('Night school') && !(await a.call('GET', '/api/data/education/deleted')).items.length, 'and can be brought back');
    await a.call('DELETE', `/api/data/education/${school.id}`);
    const noHist = await fetch(`${a.base}/api/data/employment/${job.id}/history`, { headers: { authorization: `Bearer ${(await a.call('POST', '/api/keys', { name: 'IDs only', scopes: ['ids:read'] })).secret}` } });
    ok(noHist.status === 403, "history needs the category's read scope");
    // A date range applies to the date a kind is dated by: a receipt's purchase date, not when it was added.
    const shop = await org('Range Test Cafe');
    const rEarly = await a.call('POST', '/api/data/receipts', { data: { merchant: shop, purchased: '2026-08-02', total: { amount: 4, currency: 'USD' } } });
    const rLate = await a.call('POST', '/api/data/receipts', { data: { merchant: shop, purchased: '2026-11-12', total: { amount: 20.52, currency: 'USD' } } });
    const inNov = (await a.call('GET', '/api/data/receipts?from=2026-11-11&to=2026-11-13')).items.map((x: any) => x.id);
    ok(inNov.includes(rLate.id) && !inNov.includes(rEarly.id), 'from/to on receipts filters by the purchase date');
    for (const x of [rEarly, rLate]) await a.call('DELETE', `/api/data/receipts/${x.id}`);
    // MCP: an assistant works through the same API with its key
    const mcpKey = await a.call('POST', '/api/keys', { name: 'Muse', scopes: ['employment:read', 'employment:write', 'documents:read'] });
    let rpcId = 0;
    const mcp = async (method: string, params: object = {}, secret = mcpKey.secret) => {
      const r = await fetch(`${a.base}/api/mcp`, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
      return { status: r.status, body: r.status === 200 ? await r.json() : null };
    };
    const tool = async (name: string, args: object = {}) => (await mcp('tools/call', { name, arguments: args })).body.result;
    const init = (await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } })).body.result;
    ok(init.protocolVersion === '2025-06-18' && init.capabilities.tools && init.serverInfo.name === 'little-dipper', 'MCP initialize negotiates the protocol and offers tools');
    const toolNames = (await mcp('tools/list')).body.result.tools.map((t: any) => t.name);
    ok(['whoami', 'list_kinds', 'search_records', 'add_records', 'upload_document', 'upcoming_dates'].every((n) => toolNames.includes(n)) && !toolNames.some((n: string) => n.includes('delete')), 'MCP lists the assistant tools, and none deletes');
    ok((await mcp('tools/list', {}, 'ldk_live_nope')).status === 401 && (await fetch(`${a.base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', origin: a.base, cookie: [...a.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status === 401, 'MCP refuses a bad key and the browser session cookie');
    const me = (await tool('whoami')).structuredContent;
    ok(me.name === 'Muse' && me.scopes.includes('employment:write') && !me.scopes.includes('admin:*'), 'whoami tells the assistant its own name and scopes');
    const kinds = (await tool('list_kinds')).structuredContent.kinds;
    ok(kinds.length === 1 && kinds[0].kind === 'employment' && kinds[0].fields.some((f: any) => f.key === 'employer'), 'list_kinds shows only the kinds the key can read, with their fields');
    ok((await tool('get_record', { kind: 'ids', id: 'x' })).isError, 'a kind outside the grant is a tool error, not a crash');
    const found = (await tool('search_records', { query: 'alder' })).structuredContent.records;
    ok(found.length === 1 && found[0].masked.includes('employeeId') && found[0].data.employeeId !== 'AS-0042', 'search_records finds the job, with secrets still masked');
    const batch = (await tool('add_records', { kind: 'employment', records: [{ data: { employer: await org('Globex'), title: 'Analyst' }, validFrom: '2015-01', validTo: '2016-06' }, { data: { title: 'No employer' } }] })).structuredContent;
    ok(batch.added === 1 && batch.failed === 1 && batch.results[1].error, 'add_records adds what it can and says what failed and why');
    const globex = await a.call('GET', `/api/data/employment/${batch.results[0].id}`);
    ok(globex.source.type === 'app' && globex.updatedByLabel === 'Muse', "the assistant's record is credited to it");
    ok((await tool('add_records', { kind: 'employment', records: Array.from({ length: 51 }, () => ({ data: { title: 'x' } })) })).isError, 'a batch over 50 is refused');
    ok((await tool('upload_document', { name: 'x.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') })).isError, 'uploading needs documents:write');
    await a.call('DELETE', `/api/data/employment/${batch.results[0].id}`);
    // Assistant modes, Review and secrets
    const empScopes = ['employment:read', 'employment:write'];
    // An assistant is a party with a share: what it sees and can change lives there, and its key carries nothing itself.
    const asParty = async (mode: string, opts: { secrets?: boolean; name?: string; everything?: boolean } = {}) => {
      const party = await a.call('POST', '/api/parties', { type: 'assistant', name: opts.name ?? `Muse (${mode})` });
      const write = mode === 'answer' ? 'none' : mode;
      await a.call('PUT', `/api/parties/${party.id}/share`, opts.everything
        ? { everything: { includeSecret: !!opts.secrets }, basic: true, write, confirm: true }
        : { categories: { employment: { scope: 'all', includeSecret: !!opts.secrets } }, write, confirm: true });
      return { ...(await a.call('POST', '/api/keys', { party: party.id })), party: party.id };
    };
    const asKey = async (mode: string, secrets = false) => (await asParty(mode, { secrets })).secret as string;
    const as = (secret: string) => async (name: string, args: object = {}) => (await mcp('tools/call', { name, arguments: args }, secret)).body.result;
    const answerer = as(await asKey('answer'));
    ok((await answerer('whoami')).structuredContent.assistant.mode === 'answer', 'whoami tells an assistant its mode');
    const initechId = await org('Initech');
    const ro = await answerer('add_record', { kind: 'employment', data: { employer: initechId } });
    ok(ro.isError && ro.content[0].text.startsWith('read_only'), 'an answer-only assistant can read but not change anything');
    const suggesterSecret = await asKey('suggest');
    const suggester = as(suggesterSecret);
    const jobsBefore = (await a.call('GET', '/api/data/employment')).items.length;
    const proposed = (await suggester('add_record', { kind: 'employment', data: { employer: initechId, title: 'Engineer' }, validFrom: '2012' })).structuredContent;
    ok(proposed.status === 'pending_review' && (await a.call('GET', '/api/data/employment')).items.length === jobsBefore, 'in suggest mode a new record waits in Review instead of saving');
    ok((await suggester('add_record', { kind: 'employment', data: { title: 'No employer' } })).isError, 'a suggestion is checked straight away, so the assistant hears about mistakes');
    const queue = (await a.call('GET', '/api/reviews')).items;
    ok(queue.length === 1 && queue[0].by === 'Muse (suggest)' && queue[0].changes.some((c: any) => c.key === 'employer' && c.to === 'Initech'), 'the owner sees the suggestion, who made it and what it changes');
    const approved = await a.call('POST', `/api/reviews/${queue[0].id}/approve`);
    const initech = await a.call('GET', `/api/data/employment/${approved.record.id}`);
    ok(approved.status === 'approved' && initech.source.type === 'app' && initech.updatedByLabel === 'Muse (suggest)', 'approving saves it, credited to the assistant');
    await a.call('POST', `/api/reviews/${queue[0].id}/approve`, undefined, [409]);
    const edit = (await suggester('update_record', { kind: 'employment', id: initech.id, notes: 'Left for a startup' })).structuredContent;
    await a.call('POST', `/api/reviews/${edit.reviewId}/reject`);
    ok((await a.call('GET', `/api/data/employment/${initech.id}`)).notes === '' && (await a.call('GET', '/api/reviews?status=rejected')).items.length === 1, 'a turned-down suggestion changes nothing');
    // A suggestion can bring the new organisations it needs; they exist only once the owner approves (BRY-114).
    const partyNames = async () => (await a.call('GET', '/api/parties')).items.map((x: any) => x.name);
    const withNew = (await suggester('add_record', { kind: 'employment', data: { employer: 'new:pp', title: 'Engineer' }, newParties: [{ ref: 'pp', type: 'organisation', name: 'Pied Piper', website: 'piedpiper.com', mcp: 'https://piedpiper.com/mcp' }] })).structuredContent;
    ok(withNew.status === 'pending_review' && !(await partyNames()).includes('Pied Piper'), 'a suggestion can name a new organisation, and nothing is created yet');
    const npItem = (await a.call('GET', '/api/reviews')).items.find((r: any) => r.id === withNew.reviewId);
    ok(npItem.changes.some((c: any) => c.label === 'New organisation' && c.to === 'Pied Piper · https://piedpiper.com/ · MCP https://piedpiper.com/mcp') && npItem.changes.some((c: any) => c.key === 'employer' && c.to === 'Pied Piper (new)'), 'the owner sees the new organisation as part of the suggestion');
    const npSaved = await a.call('POST', `/api/reviews/${withNew.reviewId}/approve`);
    const pp = (await a.call('GET', '/api/parties')).items.find((x: any) => x.name === 'Pied Piper');
    ok(pp && pp.type === 'organisation' && npSaved.record.data.employer === pp.id, 'approving creates the organisation and the entry together');
    const ppMethods = (await a.call('GET', `/api/parties/${pp.id}`)).methods;
    ok(ppMethods.some((m: any) => m.kind === 'website' && m.value === 'https://piedpiper.com/') && ppMethods.some((m: any) => m.kind === 'mcp'), 'a new organisation keeps the web and MCP addresses it came with');
    const badAddr = await a.call('POST', '/api/parties', { type: 'organisation', name: 'Bad Address Co', methods: [{ kind: 'api', value: 'not a url at all' }] }, [400]);
    ok(badAddr.code === 'invalid_value', 'an API address must be a web address');
    const ppAgain = (await suggester('add_record', { kind: 'employment', data: { employer: 'new:x', title: 'Again' }, newParties: [{ ref: 'x', type: 'organisation', name: 'pied piper' }] })).structuredContent;
    const reused = await a.call('POST', `/api/reviews/${ppAgain.reviewId}/approve`);
    ok(reused.record.data.employer === pp.id && (await partyNames()).filter((n: string) => n.toLowerCase() === 'pied piper').length === 1, 'an organisation already on the node is used, not added twice');
    const declined = (await suggester('add_record', { kind: 'employment', data: { employer: 'new:h', title: 'Analyst' }, newParties: [{ ref: 'h', type: 'organisation', name: 'Hooli XYZ' }] })).structuredContent;
    await a.call('POST', `/api/reviews/${declined.reviewId}/reject`);
    ok(!(await partyNames()).includes('Hooli XYZ'), 'turning it down creates nothing');
    ok((await suggester('add_record', { kind: 'employment', data: { employer: 'new:nobody', title: 'X' } })).isError, 'a new: name that isn\'t listed is refused');
    for (const r of (await a.call('GET', '/api/data/employment')).items.filter((x: any) => x.data.employer === pp.id)) await a.call('DELETE', `/api/data/employment/${r.id}`);
    const noDelete = await fetch(`${a.base}/api/data/employment/${initech.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${suggesterSecret}` } });
    ok(noDelete.status === 403 && (await noDelete.json()).code === 'owner_only', 'an assistant can never delete, even through the API');
    const maker = as(await asKey('make'));
    const mixed = (await maker('update_record', { kind: 'employment', id: job.id, notes: 'Lead designer since 2024', data: { employeeId: 'AS-9999' } })).structuredContent;
    const jobAfter = await a.call('POST', `/api/data/employment/${job.id}/reveal`);
    ok(mixed.pendingReview?.status === 'pending_review' && jobAfter.notes === 'Lead designer since 2024' && jobAfter.data.employeeId === 'AS-0042', 'in make mode the change saves, but a secret value waits in Review');
    const secretItem = (await a.call('GET', '/api/reviews')).items.find((r: any) => r.reason === 'secret');
    ok(secretItem.changes[0].to === 'AS-9999' && secretItem.changes[0].from === 'AS-0042', 'the owner sees the proposed secret next to the current one');
    ok((await maker('list_review_items')).structuredContent.items[0].changes[0].to !== 'AS-9999', 'the assistant sees its own pending secret masked');
    await a.call('POST', `/api/reviews/${secretItem.id}/reject`);
    await a.call('PATCH', `/api/data/employment/${job.id}`, { notes: '' });
    ok((await maker('get_record', { kind: 'employment', id: job.id })).structuredContent.data.employeeId !== 'AS-0042', 'secret fields stay masked for an assistant by default');
    // Files the owner uploads, an assistant files (it never retypes a file as base64).
    const ownerUpload = async (name: string) => (await (await fetch(`${a.base}/api/documents?name=${name}`, { method: 'POST', headers: { 'content-type': 'application/pdf', origin: a.base, cookie: [...a.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: Buffer.from('%PDF-1.4\n%%EOF') })).json()).id as string;
    const filer = as((await asParty('make', { everything: true, name: 'Filer (make)' })).secret);
    const offerDoc = await ownerUpload('offer.pdf');
    const filed = (await filer('file_document', { id: offerDoc, kind: 'employment', recordId: job.id, documentKind: 'contract' })).structuredContent;
    const offerAfter = await a.call('GET', `/api/documents/${offerDoc}`);
    ok(filed.filed && offerAfter.status === 'filed' && offerAfter.links.some((l: any) => l.recordId === job.id), 'an assistant that makes changes files an uploaded document on its record');
    const suggestFiler = as((await asParty('suggest', { everything: true, name: 'Filer (suggest)' })).secret);
    const payDoc = await ownerUpload('paystub.pdf');
    const waiting = (await suggestFiler('file_document', { id: payDoc, kind: 'employment', recordId: job.id, note: 'Pay stub' })).structuredContent;
    const payAfter = await a.call('GET', `/api/documents/${payDoc}`);
    ok(!waiting.filed && payAfter.status === 'inbox' && payAfter.suggestions.length === 1, 'an assistant that suggests leaves it waiting on the document for the owner');
    await a.call('POST', `/api/documents/${payDoc}/suggestions/${payAfter.suggestions[0].id}/accept`, {});
    ok((await a.call('GET', `/api/documents/${payDoc}`)).links.some((l: any) => l.recordId === job.id), 'one click files it');
    const trusted = as(await asKey('answer', true));
    ok((await trusted('get_record', { kind: 'employment', id: job.id })).structuredContent.data.employeeId === 'AS-0042', 'an assistant reads secret details only once the owner includes them for that category');
    const leaving = await asParty('suggest', { name: 'Muse (leaving)' });
    await as(leaving.secret)('add_record', { kind: 'employment', data: { employer: await org('Hooli'), title: 'Engineer' } });
    await a.call('DELETE', `/api/keys/${leaving.id}`);
    const orphan = (await a.call('GET', '/api/reviews')).items.find((r: any) => r.by === 'Muse (leaving)');
    ok(orphan && (await a.call('POST', `/api/reviews/${orphan.id}/approve`)).status === 'approved', "a disconnected assistant's suggestions stay, and can still be approved");
    for (const r of (await a.call('GET', '/api/data/employment')).items.filter((x: any) => [initechId, orgIds.get('Hooli')].includes(x.data.employer))) await a.call('DELETE', `/api/data/employment/${r.id}`);
    // Provenance and undo
    const undoKey = await asParty('make', { name: 'Muse (undo)' });
    const muse = as(undoKey.secret);
    const clerk = await a.call('POST', '/api/data/employment', { data: { employer: await org('Initrode'), title: 'Clerk', department: 'Austin' }, validFrom: '2010' });
    await muse('update_record', { kind: 'employment', id: clerk.id, notes: 'Promoted', data: { title: 'Manager', department: 'Dallas' } });
    await a.call('PATCH', `/api/data/employment/${clerk.id}`, { data: { department: 'Houston' } });
    const added = (await muse('add_record', { kind: 'employment', data: { employer: await org('Vandelay'), title: 'Importer' } })).structuredContent;
    const addedNow = await a.call('GET', `/api/data/employment/${added.id}`);
    ok(addedNow.sourceLabel === 'Muse (undo)' && addedNow.updatedByLabel === 'Muse (undo)', "a record says which assistant added it");
    const sessions = (await a.call('GET', `/api/keys/${undoKey.id}/sessions`)).items;
    ok(sessions.length === 1 && sessions[0].changes === 2 && sessions[0].records.some((r: any) => r.added && r.recordId === added.id), "an assistant's changes are grouped into a session");
    const undone = (await a.call('POST', `/api/keys/${undoKey.id}/sessions/undo`, { start: sessions[0].start })).results;
    const clerkNow = await a.call('GET', `/api/data/employment/${clerk.id}`);
    const clerkResult = undone.find((r: any) => r.recordId === clerk.id);
    ok(clerkNow.data.title === 'Clerk' && clerkNow.notes === '' && clerkNow.data.department === 'Houston' && clerkResult.skipped.includes('Department'), "undoing a session puts back the assistant's changes but keeps the owner's later edit, and says so");
    ok(undone.find((r: any) => r.recordId === added.id).outcome === 'removed' && (await a.call('GET', '/api/data/employment/deleted')).items.some((v: any) => v.record.id === added.id), 'a record the assistant added is removed, and stays recoverable');
    await muse('update_record', { kind: 'employment', id: clerk.id, notes: 'Second try' });
    const lastChange = (await a.call('GET', `/api/data/employment/${clerk.id}/history`)).items[0];
    const one = await a.call('POST', `/api/data/employment/${clerk.id}/history/${lastChange.version}/undo`);
    ok(one.outcome === 'reverted' && (await a.call('GET', `/api/data/employment/${clerk.id}`)).notes === '', 'a single assistant change can be undone from history');
    const ownerChange = (await a.call('GET', `/api/data/employment/${clerk.id}/history`)).items.find((v: any) => v.by.type === 'owner');
    await a.call('POST', `/api/data/employment/${clerk.id}/history/${ownerChange.version}/undo`, undefined, [400]);
    await a.call('DELETE', `/api/data/employment/${clerk.id}`);
    // Every scope respects the mode, not just records; only the owner manages keys; core identity always waits
    const wide = ['records:read', 'records:write', 'documents:read', 'documents:write', 'owner:read', 'owner:write', 'parties:read', 'parties:write'];
    for (const power of ['keys:manage', 'owner:write', 'export', 'public:write', 'audit:read']) await a.call('POST', '/api/keys', { name: 'Too much', scopes: [power] }, [400]);
    ok(true, 'no key is ever given an owner-only power: keys, account, export, public page, activity log');
    const wideKey = async (mode: string) => (await asParty(mode, { everything: true, name: `Muse (${mode}, wide)` })).secret as string;
    const rest = (secret: string) => async (method: string, path: string, body?: unknown, type = 'application/json') => {
      const res = await fetch(a.base + path, { method, headers: { authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': type } : {}) }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const readOnly = rest(await wideKey('answer'));
    const readerWrites = [
      await readOnly('POST', '/api/documents?name=r.png', pixel, 'image/png'),
      await readOnly('PATCH', '/api/owner', { prefs: { showTechnical: true } }),
      await readOnly('POST', '/api/parties', { type: 'person', name: 'Someone' }),
    ];
    ok(readerWrites.every((r) => r.status === 403), 'an answer-only assistant changes nothing anywhere: documents, account or contacts');
    const suggester2 = rest(await wideKey('suggest'));
    const sDoc = await suggester2('POST', '/api/documents?name=s.png&link=employment:none', pixel, 'image/png');
    ok(sDoc.status === 201 && sDoc.body.status === 'inbox' && !sDoc.body.links.length && sDoc.body.message, 'in suggest mode an uploaded document waits unfiled in the inbox, and the assistant is told');
    const sBlocked = [
      await suggester2('PATCH', `/api/documents/${sDoc.body.id}`, { title: 'Renamed' }),
      await suggester2('PATCH', '/api/owner', { prefs: { showTechnical: true } }),
      await suggester2('POST', '/api/parties', { type: 'person', name: 'Someone' }),
    ];
    ok(sBlocked.every((r) => r.status === 403) && sBlocked[0].body.code === 'needs_review' && sBlocked[2].body.code === 'needs_review', "in suggest mode, changes that can't wait in Review yet are refused with a clear reason");
    ok((await suggester2('DELETE', `/api/documents/${sDoc.body.id}`)).body.code === 'owner_only', 'an assistant can never delete a document');
    ok((await suggester2('GET', '/api/keys')).status === 403, "an assistant can't see or manage keys");
    ok((await suggester2('PUT', `/api/parties/${(await a.call('GET', '/api/parties')).items[0].id}/share`, { everything: { includeSecret: true }, confirm: true })).status === 403, 'no assistant can change what anyone sees, including itself');
    const maker2 = rest(await wideKey('make'));
    const pending = async (r: { status: number; body: any }) => r.status === 202 && r.body.status === 'pending_review' && r.body.message.includes('core identity');
    ok(await pending(await maker2('POST', '/api/data/names', { data: { kind: 'legal', full: 'Alex Q. Sample' } })), 'in make mode a legal name still waits for the owner');
    ok((await maker2('POST', '/api/data/names', { data: { kind: 'other', otherKind: 'nickname', full: 'Lex' } })).status === 201, 'a nickname follows the mode');
    ok(await pending(await maker2('POST', '/api/data/contact_methods', { data: { kind: 'email', value: 'alex@example.com' } })), 'a new email or phone always waits for the owner');
    ok(await pending(await maker2('POST', '/api/data/residences', { data: { street1: '1 New St', city: 'Boise', country: 'US' }, validFrom: '2026-01' })), 'a new current address always waits for the owner');
    ok((await maker2('POST', '/api/data/residences', { data: { street1: '9 Old Rd', city: 'Boise', country: 'US' }, validFrom: '2001-01', validTo: '2003-01' })).status === 201, 'a past address follows the mode');
    const homeNow = (await a.call('GET', '/api/data/residences?current=true')).items[0];
    ok(await pending(await maker2('PATCH', `/api/data/residences/${homeNow.id}`, { validTo: '2026-02' })), 'ending the current address waits for the owner');
    const lex = (await a.call('GET', '/api/data/names')).items.find((n: any) => n.data.full === 'Lex');
    const prot = await maker2('PATCH', `/api/data/names/${lex.id}`, { sensitivity: 'secret' });
    ok(prot.status === 202 && prot.body.message.includes('owner’s call'), 'who can see an entry is the owner’s call: an assistant’s change waits in Review');
    ok((await maker2('PATCH', '/api/owner', { prefs: { showTechnical: true } })).status === 403, 'only the owner changes their account settings');
    await a.call('PATCH', '/api/owner', { prefs: { showTechnical: true } });
    const myLook = { theme: 'forest', mode: 'dark', textSize: 'larger', font: 'classic' };
    const afterLook = await a.call('PATCH', '/api/owner', { prefs: { appearance: myLook } });
    ok(JSON.stringify(afterLook.prefs.appearance) === JSON.stringify(myLook) && afterLook.prefs.showTechnical === true, 'appearance is saved on the node, and saving it leaves other preferences alone');
    ok((await a.call('PATCH', '/api/owner', { prefs: { appearance: { ...myLook, mode: 'neon' } } }, [400])).code === 'invalid_value', 'an unknown light/dark mode is refused');
    await a.call('PATCH', '/api/owner', { prefs: { showTechnical: false } });
    for (const r of (await a.call('GET', '/api/reviews')).items) await a.call('POST', `/api/reviews/${r.id}/reject`);
    // OAuth: an assistant platform connects without anyone copying a key
    const prm = await (await fetch(`${a.base}/.well-known/oauth-protected-resource`)).json();
    const noToken = await fetch(`${a.base}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    ok(prm.resource === `${a.base}/api/mcp` && prm.authorization_servers[0] === a.base && noToken.status === 401 && noToken.headers.get('www-authenticate')!.includes('resource_metadata='), 'MCP points an unauthenticated assistant to its OAuth metadata');
    const asm = await (await fetch(`${a.base}/.well-known/oauth-authorization-server`)).json();
    ok(asm.issuer === a.base && asm.code_challenge_methods_supported.includes('S256') && asm.registration_endpoint.endsWith('/oauth/register'), 'the node describes itself as an OAuth server, PKCE required');
    const oaReg = async (body: object) => fetch(`${a.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    ok((await oaReg({ client_name: 'Evil', redirect_uris: ['http://evil.example/cb'] })).status === 400, 'registration refuses a plain-http return address');
    const oaClient = await (await oaReg({ client_name: 'Muse', redirect_uris: ['https://muse.example/callback'] })).json();
    const verifier = b64u(crypto.randomBytes(32));
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const authQ = { client_id: oaClient.client_id, redirect_uri: 'https://muse.example/callback', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${a.base}/api/mcp` };
    const consentInfo = await a.call('GET', `/api/oauth/request?${new URLSearchParams(authQ)}`);
    ok(consentInfo.client.name === 'Muse' && consentInfo.client.verified === false && consentInfo.client.redirectHost === 'muse.example', 'the consent page learns who is asking, marked unverified');
    await a.call('GET', `/api/oauth/request?${new URLSearchParams({ ...authQ, redirect_uri: 'https://evil.example/cb' })}`, undefined, [400]);
    const oaDenied = await a.call('POST', '/api/oauth/authorize', { ...authQ, approve: false });
    ok(new URL(oaDenied.redirect).searchParams.get('error') === 'access_denied' && new URL(oaDenied.redirect).searchParams.get('state') === 'xyz', 'turning it down sends the assistant access_denied');
    const granted = await a.call('POST', '/api/oauth/authorize', { ...authQ, approve: true, categories: [{ domain: 'employment', scope: 'all', includeSecret: false }], write: 'suggest' });
    const oaCode = new URL(granted.redirect).searchParams.get('code')!;
    const oauthToken = async (body: Record<string, string>) => { const r = await fetch(`${a.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }); return { status: r.status, body: await r.json() }; };
    ok((await oauthToken({ grant_type: 'authorization_code', code: oaCode, client_id: oaClient.client_id, redirect_uri: authQ.redirect_uri, code_verifier: 'wrong'.padEnd(43, 'x') })).body.error === 'invalid_grant', 'a wrong PKCE verifier gets nothing');
    const granted2 = await a.call('POST', '/api/oauth/authorize', { ...authQ, approve: true, categories: [{ domain: 'employment', scope: 'all', includeSecret: false }], write: 'suggest' });
    const code2 = new URL(granted2.redirect).searchParams.get('code')!;
    const oaTok = (await oauthToken({ grant_type: 'authorization_code', code: code2, client_id: oaClient.client_id, redirect_uri: authQ.redirect_uri, code_verifier: verifier })).body;
    ok(oaTok.token_type === 'Bearer' && oaTok.expires_in <= 1800 && oaTok.refresh_token && !oaTok.scope, 'the code becomes a 30-minute token and a refresh token, carrying no permissions of its own');
    ok((await oauthToken({ grant_type: 'authorization_code', code: code2, client_id: oaClient.client_id, redirect_uri: authQ.redirect_uri, code_verifier: verifier })).body.error === 'invalid_grant', 'a code works once');
    const viaOauth = as(oaTok.access_token);
    const who = (await viaOauth('whoami')).structuredContent;
    const museParty = (await a.call('GET', '/api/parties')).items.find((p: any) => p.type === 'assistant' && p.name === 'Muse');
    const museShare = museParty && await a.call('GET', `/api/parties/${museParty.id}/share`);
    ok(who.name === 'Muse' && who.assistant.mode === 'suggest' && who.expiresAt === null && who.scopes.includes('employment:write') && !who.scopes.includes('ids:read'), 'the connected assistant sees and changes what its share says, until the owner ends it');
    ok(museShare?.write === 'suggest' && museShare.categories.employment && museShare.until === null, 'connecting made Muse a party, with a share the owner can see and change');
    ok((await viaOauth('add_record', { kind: 'employment', data: { employer: await org('Wayne Enterprises'), title: 'Butler' } })).structuredContent.status === 'pending_review', 'its changes wait in Review like any assistant');
    const r1 = (await oauthToken({ grant_type: 'refresh_token', refresh_token: oaTok.refresh_token, client_id: oaClient.client_id })).body;
    const rAgain = (await oauthToken({ grant_type: 'refresh_token', refresh_token: oaTok.refresh_token, client_id: oaClient.client_id })).body;
    ok(r1.access_token && r1.refresh_token !== oaTok.refresh_token && rAgain.access_token, 'refreshing rotates the token, and a retry within a minute still works');
    ok((await as(r1.access_token)('whoami')).structuredContent.name === 'Muse', 'the new token works');
    await a.call('PUT', `/api/parties/${museParty.id}/share`, { categories: { education: true } });
    ok((await as(r1.access_token)('whoami')).structuredContent.scopes.includes('education:read'), 'changing its share changes what it can do on its very next call');
    const oaConn = (await a.call('GET', '/api/keys')).items.find((k: any) => k.name === 'Muse' && k.contactId === museParty.id);
    await a.call('DELETE', `/api/keys/${oaConn.id}`);
    ok((await mcp('tools/list', {}, r1.access_token)).status === 401 && (await oauthToken({ grant_type: 'refresh_token', refresh_token: r1.refresh_token })).body.error === 'invalid_grant', 'disconnecting cuts off a live token immediately, and it can’t be refreshed');
    ok((await a.call('GET', `/api/oauth/request?${new URLSearchParams(authQ)}`)).previous?.write === 'suggest', 'connecting again starts from what the owner chose last time');
    const reader = await a.call('POST', '/api/oauth/authorize', { ...authQ, approve: true, everything: { includeSecret: false }, write: 'none' });
    const rtok = (await oauthToken({ grant_type: 'authorization_code', code: new URL(reader.redirect).searchParams.get('code')!, client_id: oaClient.client_id, redirect_uri: authQ.redirect_uri, code_verifier: verifier })).body;
    const rWho = (await as(rtok.access_token)('whoami')).structuredContent;
    ok(rWho.assistant.mode === 'answer' && rWho.scopes.includes('ids:read') && rWho.scopes.includes('documents:read') && !rWho.scopes.some((x: string) => x.endsWith(':write')) && rtok.expires_in <= 1800, 'Everything, answer only: it reads every category and changes nothing');
    ok((await a.call('GET', '/api/parties')).items.filter((p: any) => p.type === 'assistant' && p.name === 'Muse').length === 1, 'reconnecting reuses the same party: one relationship, one key');
    // Notifications: background work has somewhere to report
    const notes = (await a.call('GET', '/api/notifications')).items;
    ok(!notes.some((n: any) => /approval/.test(n.title)) && (await a.call('GET', '/api/reviews')).items.length > 0, 'a suggestion waiting in Review is an action (Needs you), not a notification');
    const digest = notes.find((n: any) => n.kind === 'digest' && n.title.startsWith('This month Muse'));
    ok(digest, "a connected assistant's month shows up as a digest");
    await a.call('POST', `/api/notifications/${encodeURIComponent(digest.id)}/dismiss`);
    ok(!(await a.call('GET', '/api/notifications')).items.some((n: any) => n.id === digest.id), 'a dismissed notification stays hidden');
    for (const r of (await a.call('GET', '/api/reviews')).items) await a.call('POST', `/api/reviews/${r.id}/reject`);
    // Sharing a domain with a connection
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { employment: { scope: 'current' } } });
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { ids: true } }, [409]);
    ok(true, 'secret domain needs confirmation');
    for (const id of ['tasks', 'notes']) await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { [id]: true }, confirm: true }, [400]);
    ok(true, 'tasks and notes are never shared as a whole category');
    const peek = await a.call('GET', `/api/parties/${cA.id}/preview/employment`);
    const peekSecret = await a.call('GET', `/api/parties/${cA.id}/preview/employment?secret=1`);
    const has = (p: any, key: string) => p.records.some((r: any) => r.fields.some((f: any) => f.key === key));
    ok(peek.records.length > 0 && !has(peek, 'employeeId') && has(peekSecret, 'employeeId') && typeof peek.records[0].current === 'boolean', 'a category preview shows entries as sent, secret details only when included');
    await a.call('GET', `/api/parties/${cA.id}/preview/notes`, undefined, [404]);
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    const sharedJobs = detB.sharedDomains.find((d: any) => d.domain === 'employment');
    ok(sharedJobs && sharedJobs.records.length === 1 && sharedJobs.records[0].title === 'Design lead at Alder Studio', 'B sees only the current job');
    ok(!sharedJobs.records[0].fields.some((f: any) => f.key === 'currentPay' || f.key === 'employeeId'), 'secret parts are not shared');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { employment: { scope: 'all', includeSecret: true } }, confirm: true });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    const jobs2 = detB.sharedDomains.find((d: any) => d.domain === 'employment');
    ok(jobs2.records.length === 2 && jobs2.records[0].fields.some((f: any) => f.key === 'currentPay'), 'scope all + confirmed secrets');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { employment: false } });
    detB = await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(!detB.sharedDomains.length, 'unsharing removes it');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { education: true } });
    await a.call('POST', '/api/data/education', { data: { institution: await org('Konstfack'), degree: 'MFA', outcome: 'graduated', conferredOn: '2014-06' }, validFrom: '2012-09', validTo: '2014-06' });
    await sleep(3000);
    detB = await b.call('GET', `/api/parties/${cB.id}`);
    ok(detB.sharedDomains.some((d: any) => d.domain === 'education' && d.records.length === 1), 'grant + edit nudge B to sync without asking');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { education: false } });
    console.log('calendar');
    const dentist = await a.call('POST', '/api/data/events', { data: { title: 'Dentist', start: { at: '2026-11-04T09:30', tz: 'America/New_York' }, end: { at: '2026-11-04T10:15', tz: 'America/New_York' }, location: 'Main St' } });
    const backwards = await fetch(`${a.base}/api/data/events`, { method: 'POST', headers: { 'content-type': 'application/json', origin: a.base, cookie: [...a.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ data: { title: 'Oops', start: { at: '2026-11-04T10:00', tz: 'UTC' }, end: { at: '2026-11-04T09:00', tz: 'UTC' } } }) });
    ok(backwards.status === 400 && (await backwards.json()).code === 'end_before_start', 'an event that ends before it starts is refused');
    await a.call('POST', '/api/data/events', { data: { title: 'Yoga', start: { at: '2026-11-02T18:00', tz: 'Europe/Stockholm' }, end: { at: '2026-11-02T19:00', tz: 'Europe/Stockholm' }, repeat: 'FREQ=WEEKLY;UNTIL=20261130' } });
    await a.call('POST', '/api/data/events', { data: { title: 'Book club', start: { at: '2026-01-12T19:00', tz: 'America/Los_Angeles' }, repeat: 'FREQ=MONTHLY;BYDAY=2MO' } });
    await a.call('POST', '/api/data/events', { data: { title: 'Physio', start: { at: '2026-11-03T08:00', tz: 'America/Los_Angeles' }, repeat: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=3' } });
    await a.call('POST', '/api/data/events', { data: { title: 'x', start: { at: '2026-11-03T08:00', tz: 'America/Los_Angeles' }, repeat: 'weekly' } }, [400]);
    await a.call('POST', '/api/data/events', { data: { title: 'Design conference', start: { at: '2026-11-18T00:00', tz: 'America/Los_Angeles' }, end: { at: '2026-11-20T00:00', tz: 'America/Los_Angeles' }, allDay: true } });
    const ada = await a.call('POST', '/api/parties', { type: 'person', name: 'Ada', birthDate: '1990-11-12' });
    await a.call('POST', '/api/data/relationships', { data: { party: ada.id, relation: 'sibling' } });
    const marital = async () => (await a.call('GET', '/api/profile')).items.find((l: any) => l.key === 'marital_status')?.value;
    ok(await marital() === undefined, 'no partner entries: no marital status line (unknown isn’t "single")');
    const ex = await a.call('POST', '/api/parties', { type: 'person', name: 'Sam Ex' });
    const wed = await a.call('POST', '/api/data/relationships', { data: { party: ex.id, relation: 'spouse', endedBy: 'divorce' }, validFrom: '2010-06', validTo: '2015-02' });
    ok(await marital() === 'Divorced', 'a marriage that ended in divorce: Divorced');
    const now = await a.call('POST', '/api/parties', { type: 'person', name: 'Robin Now' });
    await a.call('POST', '/api/data/relationships', { data: { party: now.id, relation: 'spouse', legallySeparated: true }, validFrom: '2019-08' });
    ok(await marital() === 'Married, legally separated', 'a current marriage: Married, and legal separation said as it is');
    await a.call('POST', '/api/data/relationships', { data: { party: ada.id, relation: 'sibling', legallySeparated: true } }, [400]);
    ok(wed.title === 'Sam Ex (Spouse)', 'legal separation only applies to a spouse or civil union; titles show names');
    await a.call('POST', '/api/data/travel', { data: { country: 'JP', city: 'Kyoto', purpose: 'leisure' }, validFrom: '2026-11-24', validTo: '2026-11-27' });
    const cal = (await a.call('GET', '/api/calendar?from=2026-11-01&to=2026-11-30')).items;
    const yoga = cal.filter((i: any) => i.title === 'Yoga');
    ok(cal.some((i: any) => i.recordId === dentist.id && i.start.at === '2026-11-04T09:30:00-05:00' && i.end.at === '2026-11-04T10:15:00-05:00' && i.location === 'Main St'), 'a timed event is on the calendar with its zone');
    ok(yoga.length === 5 && yoga.map((i: any) => i.startDate).join() === '2026-11-02,2026-11-09,2026-11-16,2026-11-23,2026-11-30' && yoga.every((i: any) => i.start.at.endsWith('T18:00:00+01:00')), 'a weekly event repeats until its end date, at the same local time');
    ok(cal.some((i: any) => i.title === 'Design conference' && i.allDay && i.startDate === '2026-11-18' && i.endDate === '2026-11-20'), 'an all-day event spans its days');
    ok(cal.some((i: any) => i.kind === 'birthday' && i.title === 'Ada’s birthday' && i.detail === 'turns 36' && i.startDate === '2026-11-12'), 'birthdays come from the people themselves');
    ok(cal.some((i: any) => i.title === 'Book club' && i.startDate === '2026-11-09'), 'a monthly rule finds the second Monday');
    ok(cal.filter((i: any) => i.title === 'Physio').map((i: any) => i.startDate).join() === '2026-11-03,2026-11-05,2026-11-17', 'every other week on Tuesday and Thursday, three times');
    ok(cal.some((i: any) => i.kind === 'trip' && i.startDate === '2026-11-24' && i.endDate === '2026-11-27'), 'trips span their days');
    ok(cal.map((i: any) => i.startDate).every((d: string, i: number, all: string[]) => !i || all[i - 1] <= d), 'the calendar is in date order');
    await a.call('GET', '/api/calendar?from=2026-11-30&to=2026-11-01', undefined, [400]);
    ok(true, 'a backwards range is refused');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { events: true } });
    await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    const calB = (await b.call('GET', '/api/calendar?from=2026-11-01&to=2026-11-30')).items;
    ok(calB.some((i: any) => i.title === 'Dentist' && i.contact?.name === 'Maya Lindqvist' && i.start.at === '2026-11-04T09:30:00-05:00') && calB.filter((i: any) => i.title === 'Yoga').length === 5, "shared events show on the contact's calendar, with whose they are");
    ok(!calB.some((i: any) => i.kind === 'birthday' || i.kind === 'trip'), 'only events are shared, not the dates in other categories');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { events: false } });
    await b.call('GET', `/api/parties/${cB.id}?sync=1`);
    ok(!(await b.call('GET', '/api/calendar?from=2026-11-01&to=2026-11-30')).items.some((i: any) => i.contact), 'unsharing takes them off');
    console.log('receipts & documents');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const cookieOf = (c: Client) => [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const asOwner = () => ({ cookie: cookieOf(a) });
    const raw = (method: string, p: string, bytes: Buffer, type: string, headers: Record<string, string> = asOwner()) =>
      fetch(a.base + p, { method, headers: { origin: a.base, 'content-type': type, ...headers }, body: bytes });
    const json = async (r: Response) => ({ status: r.status, body: await r.json() });
    // Upload into the inbox
    const up = await json(await raw('POST', '/api/documents?name=license-front.png', png, 'image/png'));
    ok(up.status === 201 && up.body.status === 'inbox' && up.body.title === 'license-front' && up.body.pages.length === 1, 'upload lands in the documents inbox');
    ok((await raw('POST', '/api/documents?name=x.png', Buffer.from('not really a png'), 'image/png')).status === 400, 'contents must match the declared type');
    ok((await raw('POST', '/api/documents?name=x.txt', Buffer.from('hello'), 'text/plain')).status === 415, 'only photos and PDFs are accepted');
    const twoPages = await json(await raw('POST', `/api/documents/${up.body.id}/pages?name=license-back.png`, png, 'image/png'));
    ok(twoPages.body.pages.length === 2, 'a second page (the back of the card)');
    const got = await fetch(`${a.base}/api/files/${up.body.pages[0].id}`, { headers: asOwner() });
    ok(got.status === 200 && got.headers.get('content-type') === 'image/png' && Buffer.from(await got.arrayBuffer()).equals(png), 'a page comes back byte for byte');
    // An assistant reads it and suggests an entry; the owner accepts
    const helper = await a.call('POST', '/api/keys', { name: 'Document reader', scopes: ['documents:read', 'documents:write'] });
    const asHelper = { authorization: `Bearer ${helper.secret}` };
    const inbox = await (await fetch(`${a.base}/api/documents?status=inbox`, { headers: asHelper })).json();
    ok(inbox.items.some((d: any) => d.id === up.body.id), 'an assistant key finds new documents in the inbox');
    const bad = await fetch(`${a.base}/api/documents/${up.body.id}/suggestions`, { method: 'POST', headers: { ...asHelper, 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'ids', data: { kind: 'drivers_license', number: 'WDL123', expires: 'soon' } }) });
    ok(bad.status === 400, 'a suggestion with invalid values is refused up front');
    const sug = await (await fetch(`${a.base}/api/documents/${up.body.id}/suggestions`, { method: 'POST', headers: { ...asHelper, 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'ids', data: { kind: 'drivers_license', number: 'WDL123', issuer: 'US', authority: 'WA', expires: '2030-05-01' }, note: 'Washington license, front and back' }) })).json();
    ok(sug.suggestions.length === 1 && sug.status === 'inbox', 'the assistant leaves a suggestion; nothing is changed yet');
    const self = await fetch(`${a.base}/api/documents/${up.body.id}/suggestions/${sug.suggestions[0].id}/accept`, { method: 'POST', headers: { ...asHelper, 'content-type': 'application/json' }, body: '{}' });
    ok(self.status === 403, "an assistant can't accept its own suggestion");
    await fetch(`${a.base}/api/documents/${up.body.id}`, { method: 'PATCH', headers: { ...asHelper, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'WASHINGTON DRIVER LICENSE WDL123' }) });
    ok((await a.call('GET', '/api/documents?q=wdl123')).items.length === 1, 'text read by the assistant makes the document searchable');
    const accepted = await a.call('POST', `/api/documents/${up.body.id}/suggestions/${sug.suggestions[0].id}/accept`, {});
    ok(accepted.record.domain === 'ids' && accepted.record.source.type === 'app' && accepted.document.status === 'filed' && accepted.document.links[0].recordId === accepted.record.id && !accepted.document.suggestions.length, 'owner accepts: the ID entry is created, linked and the document filed');
    const idsList = (await a.call('GET', '/api/data/ids')).items;
    ok(idsList.find((r: any) => r.id === accepted.record.id).documents[0].pages.length === 2, 'the ID entry shows its card scan (front and back)');
    // Scopes follow links
    const emp2 = await a.call('POST', '/api/keys', { name: 'Jobs only', scopes: ['employment:read'] });
    ok((await fetch(`${a.base}/api/files/${up.body.pages[0].id}`, { headers: { authorization: `Bearer ${emp2.secret}` } })).status === 403, "a key for another category can't open the scan");
    // Share link for someone without a Little Dipper
    const share = await a.call('POST', `/api/documents/${up.body.id}/shares`, { hours: 24 });
    const token = share.url.split('/s/')[1];
    const viewed = await (await fetch(`${a.base}/public/shared/${token}`)).json();
    ok(viewed.title === 'license-front' && viewed.pages.length === 2 && viewed.sharedBy === 'Maya Lindqvist', 'a share link opens without signing in');
    ok((await fetch(`${a.base}/public/shared/${token}/files/${viewed.pages[1].id}`)).status === 200, 'pages load through the share link');
    ok((await fetch(`${a.base}/public/shared/${token.split('.')[0]}.wrong`)).status === 404, 'a wrong token gets nothing');
    ok((await fetch(`${a.base}/api/documents/${up.body.id}/shares`, { method: 'POST', headers: { ...asHelper, 'content-type': 'application/json' }, body: '{"hours":24}' })).status === 403, 'only the owner can create share links');
    await a.call('DELETE', `/api/documents/${up.body.id}/shares/${share.id}`);
    ok((await fetch(`${a.base}/public/shared/${token}`)).status === 404, 'turning a share link off works at once');
    // Copies for people without a Little Dipper: a snapshot as a link, a file or text in an email
    const allJobs = (await a.call('GET', '/api/data/employment')).items;
    await a.call('POST', '/api/copies', { items: [{ domain: 'employment', includeSecret: true }] }, [409]);
    ok(true, 'secret details in a copy need confirmation');
    const cp = await a.call('POST', '/api/copies', { items: [{ domain: 'employment', recordIds: [job.id] }], to: { email: 'Pat.Landlord@example.com', name: 'Pat Okoro' }, delivery: 'link', hours: 168, note: 'For the lease' });
    ok(cp.contact?.created && cp.contact.name === 'Pat Okoro' && cp.url.includes('/c/') && cp.copy.link.active, 'sending a link to a new email adds them as a contact');
    ok(cp.email.to === 'Pat.Landlord@example.com' && cp.email.body.includes(cp.url) && cp.email.body.startsWith('Hi Pat'), 'the email is written for the owner’s mail app');
    const cpTok = cp.url.split('/c/')[1];
    const seen = await (await fetch(`${a.base}/public/copies/${cpTok}`)).json();
    ok(seen.title === 'Employment' && seen.categories[0].records.length === 1 && seen.note === 'For the lease', 'the link opens the copy without signing in');
    ok(!seen.categories[0].records[0].fields.some((f: any) => f.key === 'currentPay' || f.key === 'employeeId'), 'secret details stay out unless chosen');
    await a.call('PATCH', `/api/data/employment/${job.id}`, { data: { title: 'Studio director' } });
    const seen2 = await (await fetch(`${a.base}/public/copies/${cpTok}`)).json();
    ok(seen2.categories[0].records[0].title === 'Design lead at Alder Studio', 'a copy is a snapshot: later edits don’t reach it');
    await a.call('PATCH', `/api/data/employment/${job.id}`, { data: { title: 'Design lead' } });
    const pdf = await fetch(`${a.base}/public/copies/${cpTok}/download?format=pdf`);
    const pdfBytes = Buffer.from(await pdf.arrayBuffer());
    ok(pdf.headers.get('content-type') === 'application/pdf' && pdfBytes.subarray(0, 5).toString() === '%PDF-' && pdfBytes.subarray(-6).toString().includes('%%EOF'), 'the person with the link can save a PDF');
    const cpJson = await (await fetch(`${a.base}/public/copies/${cpTok}/download?format=json`)).json();
    ok(cpJson.format === 'little-dipper.copy/v1' && cpJson.categories[0].entries[0].details.employer === 'Alder Studio', 'and JSON');
    const again = await a.call('POST', '/api/copies', { items: [{ domain: 'employment', recordIds: allJobs.map((j: any) => j.id), includeSecret: true }], to: { email: 'pat.landlord@example.com' }, delivery: 'file', confirm: true });
    ok(!again.contact.created && again.contact.id === cp.contact.id && again.url === null && again.copy.link === null, 'the same email finds the same contact; a file copy has no link');
    const txt = await (await fetch(`${a.base}/api/copies/${again.copy.id}/download?format=txt`, { headers: asOwner() })).text();
    ok(txt.includes('Kiln Co') && txt.includes('$120,000'), 'the owner downloads the file to attach, secret details included when confirmed');
    const inl = await a.call('POST', '/api/copies', { items: [{ domain: 'employment', recordIds: [job.id] }], delivery: 'inline' });
    ok(inl.contact === null && inl.email.body.includes('Alder Studio'), 'in-the-email copies put the text in the message');
    const forPat = await a.call('GET', `/api/copies?contactId=${cp.contact.id}`);
    ok(forPat.items.length === 2 && (await a.call('GET', `/api/parties/${cp.contact.id}`)).lastActivity.text.startsWith('You sent a copy'), 'the contact page lists what you sent them');
    ok((await fetch(`${a.base}/api/copies`, { method: 'POST', headers: { ...asHelper, 'content-type': 'application/json' }, body: '{}' })).status === 403, 'only the owner’s browser can send copies');
    await a.call('DELETE', `/api/copies/${cp.copy.id}`);
    ok((await fetch(`${a.base}/public/copies/${cpTok}`)).status === 404 && (await fetch(`${a.base}/public/copies/${cpTok}/download?format=pdf`)).status === 404, 'turning the link off works at once');
    const short = await a.call('POST', '/api/copies', { items: [{ domain: 'employment' }], hours: 0 });
    ok(short.copy.link.expiresAt === null && short.copy.link.active, 'a link can run until it’s turned off');
    await a.call('DELETE', `/api/parties/${cp.contact.id}`);
    ok((await a.call('GET', '/api/copies')).items.length === 4, 'deleting the contact keeps your history of copies');
    await a.call('DELETE', `/api/copies/${inl.copy.id}?forget=1`);
    ok((await a.call('GET', '/api/copies')).items.length === 3, 'a copy can be deleted from your history');
    // Receipts: a photo becomes a receipt document linked to the entry
    const soon = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    const rc1 = await a.call('POST', '/api/data/receipts', { data: {
      merchant: await org('Blue Bottle'), purchased: '2026-10-01', total: { amount: 12.5, currency: 'USD' }, returnBy: soon,
      items: [{ description: 'Latte', quantity: 2, price: { amount: 5, currency: 'USD' } }, { description: '', quantity: '' }, { description: 'Scone', price: { amount: 2.5, currency: 'USD' } }],
    } });
    ok(rc1.title === 'Blue Bottle · $12.50' && rc1.data.items.length === 2, 'receipt with line items (blank rows dropped)');
    const rdoc = (await json(await raw('POST', `/api/documents?name=bluebottle.png&link=receipts:${rc1.id}`, png, 'image/png'))).body;
    ok(rdoc.kind === 'receipt' && rdoc.status === 'filed' && rdoc.links[0].title === 'Blue Bottle · $12.50', 'a receipt photo is filed as a receipt document on that receipt');
    await a.call('POST', '/api/data/receipts', { data: { items: [{ quantity: 1 }] } }, [400]);
    ok(true, 'line items need a description');
    const rk = await a.call('POST', '/api/keys', { name: 'Receipt reader', scopes: ['receipts:read', 'receipts:write'] });
    const asRk = { authorization: `Bearer ${rk.secret}` };
    const rc2 = await (await fetch(`${a.base}/api/data/receipts`, { method: 'POST', headers: { ...asRk, 'content-type': 'application/json' }, body: JSON.stringify({ data: { merchant: await org('Hardware Co'), purchased: '2026-10-15', total: { amount: 89.99, currency: 'USD' } } }) })).json();
    ok((await raw('POST', `/api/documents?name=hw.png&link=receipts:${rc2.id}`, png, 'image/png', asRk)).status === 201, 'a receipts key can file photos on receipts');
    ok((await raw('POST', '/api/documents?name=loose.png', png, 'image/png', asRk)).status === 403, '…but not put documents in the general library');
    ok((await fetch(`${a.base}/api/files/${up.body.pages[0].id}`, { headers: asRk })).status === 403, "…and can't open the license scan");
    const list = (await a.call('GET', '/api/data/receipts')).items;
    ok(list[0].id === rc2.id && list[1].id === rc1.id && list[1].documents.length === 1, 'receipts are ordered by purchase date, with their photos');
    const att = (await a.call('GET', '/api/attention?days=30')).items;
    ok(att.some((x: any) => x.id === rc1.id && x.part === 'Return by' && x.kind === 'deadline'), 'return-by date shows on Home');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { receipts: { scope: 'all' } } });
    const shared = (await b.call('GET', `/api/parties/${cB.id}?sync=1`)).sharedDomains.find((d: any) => d.domain === 'receipts');
    ok(shared?.records.length === 2 && shared.records.some((r: any) => r.data.items?.length === 2), 'shared receipts carry their line items');
    await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { receipts: false } });
    // Deleting an entry deletes documents linked only to it, and unlinks shared ones
    await a.call('PATCH', `/api/documents/${up.body.id}`, { links: [{ domain: 'ids', recordId: accepted.record.id }, { domain: 'receipts', recordId: rc1.id }] });
    const del1 = await a.call('DELETE', `/api/data/receipts/${rc1.id}`);
    ok(del1.documentsDeleted === 1 && (await fetch(`${a.base}/api/files/${rdoc.pages[0].id}`, { headers: asOwner() })).status === 404, 'deleting a receipt deletes its photo');
    ok((await a.call('GET', `/api/documents/${up.body.id}`)).links.length === 1, '…while a document linked elsewhere just loses that link');
    // Export and backups include pages
    const tarRes = await fetch(`${a.base}/api/export/documents`, { headers: asOwner() });
    const tarBuf = Buffer.from(await tarRes.arrayBuffer());
    ok(tarRes.status === 200 && tarBuf.subarray(257, 262).toString() === 'ustar' && tarBuf.includes(png), 'documents export is a .tar with the pages');
    const bk1 = await a.call('POST', '/api/node/backups');
    await a.call('DELETE', `/api/documents/${up.body.id}`);
    ok((await fetch(`${a.base}/api/files/${up.body.pages[0].id}`, { headers: asOwner() })).status === 404, 'deleting a document deletes its pages');
    await a.call('POST', `/api/node/backups/${bk1._id ?? bk1.id}/restore`);
    const back = await fetch(`${a.base}/api/files/${up.body.pages[0].id}`, { headers: asOwner() });
    ok(back.status === 200 && Buffer.from(await back.arrayBuffer()).equals(png), 'restoring a backup brings the pages back');
    console.log('public profile sections');
    const visitor = new Client(a.base);
    const resumeDoc = (await json(await raw('POST', '/api/documents?name=maya-resume.png&kind=resume', png, 'image/png'))).body;
    const jobs = (await a.call('GET', '/api/data/employment')).items;
    await a.call('PUT', '/api/public-profile', { sections: [{ type: 'domain', domain: 'employment', parts: ['title', 'currentPay'] }] }, [400]);
    ok(true, 'secret parts can never be public');
    await a.call('PUT', '/api/public-profile', { sections: [{ type: 'domain', domain: 'health' }] }, [400]);
    ok(true, 'non-public categories are refused');
    await a.call('PUT', '/api/public-profile', { sections: [
      { type: 'about', text: 'Ceramicist and product designer in Portland.' }, { type: 'details' },
      { type: 'domain', domain: 'employment', hidden: [jobs[1].id] }, { type: 'resume', documentId: resumeDoc.id },
    ] });
    const pubProf = await visitor.call('GET', '/public/profile');
    const work = pubProf.sections.find((x: any) => x.type === 'domain' && x.domain === 'employment');
    ok(pubProf.sections.map((x: any) => x.type).join(',') === 'about,details,domain,resume' && pubProf.fields.length > 0, 'sections come back in the owner’s order (fields kept for old clients)');
    ok(work.title === 'Work history' && work.items.length === 1 && work.items[0].title === 'Design lead at Alder Studio', 'work history shows chosen jobs, hidden ones stay off');
    ok(!JSON.stringify(work).includes('120000') && !JSON.stringify(work).includes('AS-0042'), 'pay and employee ID never appear');
    const resumeSec = pubProf.sections.find((x: any) => x.type === 'resume');
    ok((await fetch(a.base + resumeSec.document.pages[0].url)).status === 200, 'visitors can download the résumé');
    const other = (await json(await raw('POST', '/api/documents?name=private.png', png, 'image/png'))).body;
    ok((await fetch(`${a.base}/public/profile/files/${other.pages[0].id}`)).status === 404, 'other documents stay private');
    const av = await (await raw('PUT', '/api/public-profile/avatar?name=me.png', png, 'image/png')).json();
    const prof2 = await visitor.call('GET', '/public/profile');
    ok(prof2.avatarUrl === av.avatarUrl && (await fetch(a.base + av.avatarUrl)).status === 200, 'profile photo is public');
    await a.call('PUT', '/api/public-profile', { sections: [{ type: 'details' }] });
    console.log('messaging');
    const wk = await (await fetch(a.base + '/.well-known/little-dipper')).json();
    ok(wk.kind === 'node' && wk.capabilities?.includes('messages'), 'descriptor advertises the messages capability');
    const wkRes = await fetch(a.base + '/.well-known/little-dipper', { headers: { origin: 'https://someone.github.io' } });
    ok(wkRes.headers.get('access-control-allow-origin') === '*', 'any site can read the public descriptor (Big Dipper checks new nodes from the browser)');
    ok((await fetch(a.base + '/api/node/status')).headers.get('access-control-allow-origin') === null, 'the API itself stays same-origin');
    const wkB = await (await fetch(b.base + '/.well-known/little-dipper')).json();
    ok(JSON.stringify(wk.capabilities) === JSON.stringify(wkB.capabilities), 'capabilities describe the release, not the owner: both nodes list the same');
    ok(['records', 'calendar.share', 'restore'].every((c) => wk.capabilities.includes(c)) && !JSON.stringify(wk.capabilities).includes('x_'), 'capabilities name features, never custom categories');
    ok(wk.api === a.base + '/api' && wk.federation === a.base + '/peer', 'descriptor gives the api and federation addresses');
    ok((await a.call('GET', '/api/v1/node', undefined, [404])).code === 'not_found', 'no versioned paths');
    ok((await a.call('GET', '/api/employment', undefined, [404])).code === 'not_found', 'the old /api/{domain} record paths are gone');
    const msg1 = await a.call('POST', `/api/messages/conversations/${cA.id}`, { body: 'Hi Theo, testing messages' });
    ok(msg1.status === 'delivered' && msg1.direction === 'out', 'A messages B and it is delivered');
    ok((await b.call('GET', '/api/messages/unread')).count === 1, 'B has one unread message');
    const convB = await b.call('GET', `/api/messages/conversations/${cB.id}`);
    ok(convB.items.length === 1 && convB.items[0].id === msg1.id && convB.items[0].body === 'Hi Theo, testing messages', 'B stores it under the id A chose');
    await b.call('POST', `/api/messages/conversations/${cB.id}/read`, {});
    ok((await b.call('GET', '/api/messages/unread')).count === 0, 'reading the conversation clears unread');
    const answer = await b.call('POST', `/api/messages/conversations/${cB.id}`, { body: 'Got it', inReplyTo: msg1.id });
    const convA = await a.call('GET', `/api/messages/conversations/${cA.id}`);
    ok(convA.items.length === 2 && convA.items[1].id === answer.id && convA.items[1].inReplyTo === msg1.id, 'B replies and A sees the thread in order');
    // Tasks travel as messages: asked, answered, done, all in the conversation on both sides.
    const task = await a.call('POST', '/api/tasks', { title: 'Test software', due: '2026-11-14', who: cA.id });
    ok(task.asked && task.answer === 'asked', 'A asks B (connected) to do a task');
    const asks = (await b.call('GET', '/api/tasks/requests')).items;
    ok(asks.length === 1 && asks[0].title === 'Test software' && asks[0].due === '2026-11-14' && asks[0].party.id === cB.id, 'B sees the request waiting, from A');
    await b.call('POST', `/api/tasks/requests/${asks[0].messageId}`, { answer: 'accepted' });
    ok((await b.call('GET', '/api/tasks/requests')).items.length === 0, 'once B accepts, nothing is waiting');
    const mineB = (await b.call('GET', '/api/tasks')).open.find((t: any) => t.title === 'Test software');
    ok(mineB && mineB.from?.id === cB.id && mineB.due === '2026-11-14', "it becomes B's own task, asked by A");
    ok((await a.call('GET', '/api/tasks')).open.find((t: any) => t.id === task.id)?.answer === 'accepted', 'A sees B is taking care of it');
    await b.call('POST', `/api/tasks/${mineB.id}/done`, { done: true });
    ok((await a.call('GET', '/api/tasks')).done.some((t: any) => t.id === task.id && t.done), 'B ticks it off and A sees it done');
    const second = await a.call('POST', '/api/tasks', { title: 'Water the plants', who: cA.id });
    const ask2 = (await b.call('GET', '/api/tasks/requests')).items[0];
    await b.call('POST', `/api/tasks/requests/${ask2.messageId}`, { answer: 'not_now' });
    ok((await a.call('GET', '/api/tasks')).open.find((t: any) => t.id === second.id)?.answer === 'not_now' && !(await b.call('GET', '/api/tasks')).open.some((t: any) => t.title === 'Water the plants'), "B says not now: A sees it, and B doesn't get the task");
    const kindsOf = async (who: Client, id: string) => (await who.call('GET', `/api/messages/conversations/${id}`)).items.map((m: any) => m.kind).filter((k: string) => k.startsWith('task.'));
    ok(JSON.stringify(await kindsOf(a, cA.id)) === JSON.stringify(['task.assign', 'task.reply', 'task.done', 'task.assign', 'task.reply']) && JSON.stringify(await kindsOf(b, cB.id)) === JSON.stringify(await kindsOf(a, cA.id)), 'the whole exchange is in the conversation on both nodes');
    ok((await a.call('GET', '/api/messages/conversations')).items[0].last.preview === 'Can’t take this one', 'the inbox shows it in words');
    const own = await a.call('POST', '/api/tasks', { title: 'Call the bank' });
    ok(!own.asked && own.who === null, 'a task with no one else is just yours');
    const note = await a.call('POST', '/api/data/notes', { data: { text: 'Ideas for the garden\nMore tomatoes this year, fewer zucchini.' } });
    ok(note.title === 'Ideas for the garden…', 'a note is kept as written, and its title is its first line');
    // Shared entries: a link shows only entries they can also see, by title; anything else is left out.
    const gig = await a.call('POST', '/api/data/employment', { data: { employer: await org('Linkline Co'), title: 'Designer' } });
    {
      const ref = await a.call('POST', '/api/data/relationships', { data: { party: cA.id, relation: 'reference', job: gig.id } });
      await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { relationships: { scope: 'all' }, employment: false } });
      let prev = await a.call('GET', `/api/parties/${cA.id}/preview`);
      const refOut = prev.domains.find((x: any) => x.domain === 'relationships')?.records.find((r: any) => r.id === ref.id);
      ok(refOut && !refOut.fields.some((f: any) => f.key === 'job'), "a link to an entry they can't see isn't sent at all");
      await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { employment: { scope: 'all' } } });
      prev = await a.call('GET', `/api/parties/${cA.id}/preview`);
      const job = prev.domains.find((x: any) => x.domain === 'relationships')?.records.find((r: any) => r.id === ref.id)?.fields.find((f: any) => f.key === 'job');
      ok(job?.links?.[0]?.id === gig.id && job.value.includes('Designer') && job.type === 'record', 'a link to an entry they can see comes with its title, ready to open');
      const theirs = (await b.call('GET', `/api/parties/${cB.id}?sync=1`)).sharedDomains;
      const kept = theirs.find((x: any) => x.domain === 'relationships')?.records.find((r: any) => r.id === ref.id)?.fields.find((f: any) => f.key === 'job');
      ok(kept?.links?.[0]?.id === gig.id && theirs.some((x: any) => x.records.some((r: any) => r.id === gig.id)), "B's node keeps the link, and the entry it opens is there");
      await a.call('PUT', `/api/parties/${cA.id}/share`, { categories: { relationships: false, employment: false } });
    }
    await a.call('POST', `/api/messages/conversations/${cA.id}/read`, {});
    // Offline recipient: queued now, delivered by the outbox once B is back.
    // B comes back as a node from before SQLite, so everything after this also runs on a migrated node.
    await new Promise((r) => { B.proc.once('exit', r); B.proc.kill(); });
    const late = await a.call('POST', `/api/messages/conversations/${cA.id}`, { body: 'Are you there?' });
    ok(late.status === 'queued', 'a message to an offline node is queued');
    const docsB = toJsonStore(path.join(tmp, 'b'));
    B = await startNode(4202, path.join(tmp, 'b'));
    ok(!existsSync(path.join(tmp, 'b', 'store.json')) && existsSync(path.join(tmp, 'b', 'store.json.migrated')) && existsSync(path.join(tmp, 'b', 'little-dipper.db')), `B restarts on a JSON store and moves its ${docsB} documents to SQLite`);
    ok((await b.call('GET', '/api/node/status')).claimed && (await b.call('GET', `/api/messages/conversations/${cB.id}`)).items.length >= 2, 'after the move B is still claimed, signed in and has its messages');
    // (>= 2: A's outbox may already have delivered the queued message by now.)
    let arrived = false;
    for (let i = 0; i < 40 && !arrived; i++) {
      await sleep(250);
      arrived = (await a.call('GET', `/api/messages/conversations/${cA.id}`)).items.some((m: any) => m.id === late.id && m.status === 'delivered');
    }
    ok(arrived, 'the outbox delivers it once the node is back');
    const inboxA = await a.call('GET', '/api/messages/conversations');
    ok(inboxA.items[0].party.id === cA.id && inboxA.items[0].unread === 0, "A's inbox lists the conversation, already read");
    await a.call('POST', `/api/messages/conversations/${cA.id}`, { body: '   ' }, [400]);
    ok(true, 'empty messages are refused');
    const msgKey = await a.call('POST', '/api/keys', { name: 'Reader', scopes: ['owner:read'] });
    const noMsg = await fetch(a.base + '/api/messages/conversations', { headers: { authorization: `Bearer ${msgKey.secret}` } });
    ok(noMsg.status === 403, 'app key without messages:read is refused');

    const keys = (await a.call('GET', '/api/keys')).items;
    ok(!keys.some((k: any) => k.kind === 'peer') && keys.some((k: any) => k.current), 'keys list shows the session, and no secrets for connected nodes');
    const app = await a.call('POST', '/api/keys', { name: 'Home Assistant', scopes: ['owner:read'] });
    const viaKey = await fetch(a.base + '/api/owner', { headers: { authorization: `Bearer ${app.secret}` } });
    ok(viaKey.status === 200, 'app key with owner:read can read owner');
    const denied = await fetch(a.base + '/api/parties', { headers: { authorization: `Bearer ${app.secret}` } });
    ok(denied.status === 403, 'app key without parties:read is refused');

    await a.call('DELETE', `/api/federation/links/${detA.node.linkId}`);
    const afterB = (await b.call('GET', '/api/parties')).items[0];
    ok(afterB.status === 'plain' && afterB.type === 'person' && !afterB.node, 'disconnect leaves B with a plain party');
    const afterBDetail = await b.call('GET', `/api/parties/${afterB.id}`);
    ok(afterBDetail.sharedIn.length > 0 && afterBDetail.methods.some((m: any) => m.kind === 'website' && m.label === 'Little Dipper'), 'what they last shared is kept, and their Little Dipper address stays as a website');
    await a.call('POST', `/api/messages/conversations/${cA.id}`, { body: 'Still there?' }, [409]);
    ok((await a.call('GET', `/api/messages/conversations/${cA.id}`)).items.filter((m: any) => m.kind === 'text').length === 3, 'after disconnect: sending is refused, history is kept');

    console.log('big dipper');
    let bdv = await a.call('GET', '/api/big-dipper');
    ok(bdv.available && bdv.services.length === 4 && bdv.services[0].key === 'feedback' && bdv.chosen.length === 0 && bdv.settings['upgrades.mode'] === 'notify' && bdv.boundaries.length === 4, 'Big Dipper: available, four services (feedback first), nothing chosen, notices by default');
    await a.call('PUT', '/api/big-dipper', { services: ['telepathy'] }, [400]);
    await a.call('PUT', '/api/big-dipper', { services: ['upgrades'], settings: { 'upgrades.hosting': 'manual', 'upgrades.mode': 'all' } }, [400]);
    await a.call('PUT', '/api/big-dipper', { services: ['identity', 'upgrades'], settings: { 'upgrades.hosting': 'platform', 'upgrades.mode': 'all', 'identity.recheck': 'biennial' } });
    bdv = await a.call('GET', '/api/big-dipper');
    ok(bdv.chosen.join() === 'identity,upgrades' && bdv.settings['upgrades.mode'] === 'all' && !('identity.recheck' in bdv.settings), 'choices are saved; unknown services and options the hosting can’t do are refused; a retired setting is dropped');
    await a.call('POST', '/api/big-dipper/connect', { services: [] }, [400]);
    await b.call('PUT', '/api/public-profile', { connectRequests: 'anyone' });
    const bdc = await a.call('POST', '/api/big-dipper/connect', { services: ['interface'] }, [202, 409]);
    bdv = await a.call('GET', '/api/big-dipper');
    ok(bdv.contact && bdv.chosen.join() === 'interface', `connect sends the request (${bdc?.contactId ? 'new' : 'already known'}) and Big Dipper shows as a contact`);
    if (bdc?.contactId) {
      const g = await a.call('GET', `/api/parties/${bdc.contactId}`);
      ok(!g.share.basic && !g.share.lines.length, 'Big Dipper gets no profile and no fields');
    }

    console.log('backups & export');
    const bk = await a.call('POST', '/api/node/backups', {});
    ok(bk.documents > 0, `backup created (${bk.documents} documents)`);
    const exp = await fetch(a.base + '/api/export', { headers: { cookie: [...a.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    const lines = (await exp.text()).trim().split('\n').map((l) => JSON.parse(l));
    ok(lines.some((l) => l.collection === 'records' && l.data?.number === 'P1234567'), 'export includes decrypted secret values');
    ok(!lines.some((l) => l.collection === 'apiKeys'), 'export excludes credential hashes');
    ok(lines.some((l) => l.collection === 'recordVersions') && !lines.some((l) => (l.collection === 'records' || l.collection === 'recordVersions') && JSON.stringify(l.data).includes('enc:v1:')), 'export includes history, with secret record parts readable');
    const before = (await a.call('GET', '/api/data/education')).items.length;
    await a.call('POST', '/api/data/education', { data: { institution: await org('After the backup') } });
    await a.call('POST', `/api/node/backups/${bk._id ?? bk.id}/restore`);
    ok((await a.call('GET', '/api/data/education')).items.length === before, 'restoring a backup puts records back as they were');
    const kitBefore = (await a.call('GET', '/api/node')).recoveryKit;
    ok(kitBefore.due === true && kitBefore.reason === 'never' && kitBefore.savedAt === null, 'with no recovery kit saved yet, Home is told to ask for one');
    const kit = await a.call('POST', '/api/node/recovery-kit', { passphrase: 'correct horse battery' });
    const kitAfter = (await a.call('GET', '/api/node')).recoveryKit;
    ok(kitAfter.due === false && kitAfter.reason === null && kitAfter.savedAt, 'saving the kit clears the warning');
    const kitFile = path.join(tmp, 'a.ldkit');
    writeFileSync(kitFile, JSON.stringify(kit));
    let refused = false;
    try { cli(path.join(tmp, 'c'), ['restore-kit', kitFile], 'wrong passphrase\n'); } catch { refused = true; }
    ok(refused && !existsSync(path.join(tmp, 'c', 'keystore.json')), 'a wrong recovery-kit passphrase restores nothing');
    cli(path.join(tmp, 'c'), ['restore-kit', kitFile], 'correct horse battery\n');
    const C = await startNode(4203, path.join(tmp, 'c'));
    extra.push(C.proc);
    await new Promise((r) => { C.proc.once('exit', r); C.proc.kill(); });
    const idOf = (dir: string) => JSON.parse(cli(dir, ['status'])).nodeId;
    ok(idOf(path.join(tmp, 'c')) === idOf(path.join(tmp, 'a')) && idOf(path.join(tmp, 'a')) === kit.nodeId, 'the recovery kit brings back the same node identity on new hardware');
    ok((await a.call('GET', '/api/node')).deviceBackup.due === true, 'with no copy on a device yet, a device backup is due');
    const bundle = await a.call('GET', `/api/node/backups/${bk._id ?? bk.id}/download`);
    ok(bundle.format === 'ldbackup' && bundle.nodeId === kit.nodeId && /^enc:v1:[^:]+:[^:]+:[A-Za-z0-9+/=]+$/.test(bundle.data), 'a backup downloads as one encrypted file');
    const dev = (await a.call('GET', '/api/node')).deviceBackup;
    ok(dev.due === false && dev.via === 'download' && dev.lastAt, 'downloading it counts as a copy on the device');
    const bundleFile = path.join(tmp, 'a.ldbackup');
    writeFileSync(bundleFile, JSON.stringify(bundle));
    const fresh = path.join(tmp, 'e');
    cli(fresh, ['restore-kit', kitFile], 'correct horse battery\n');
    const said = cli(fresh, ['restore-backup', bundleFile]);
    const E = await startNode(4204, fresh);
    extra.push(E.proc);
    const statusE = await (await fetch('http://localhost:4204/api/node/status')).json();
    await new Promise((r) => { E.proc.once('exit', r); E.proc.kill(); });
    ok(said.includes('Restored the backup') && statusE.claimed && idOf(fresh) === kit.nodeId && countRecords(fresh) > 0 && countRecords(fresh) === countRecords(path.join(tmp, 'a')), 'kit + backup file bring the whole node back on new hardware');
    let refusedAgain = false;
    try { cli(fresh, ['restore-backup', bundleFile]); } catch { refusedAgain = true; }
    ok(refusedAgain, 'restoring a file over a node that already has an owner is refused');
    ok(Object.keys(bundle.blobs).length > 0 && Object.keys(bundle.blobs).every((id) => existsSync(path.join(fresh, 'blobs', id))), `document files travel in the backup file and come back (${Object.keys(bundle.blobs).length})`);
    console.log('restore on a new server');
    // A and B connect again, so the restore can show a live connection surviving the move.
    // (A's request from the Big Dipper step is still waiting on B, which plays Big Dipper here.)
    const req2 = (await b.call('GET', '/api/federation/requests?status=pending&direction=in')).items.find((r: any) => r.peerName === 'Maya Lindqvist');
    await b.call('POST', `/api/federation/requests/${req2._id}/accept`, {});
    await sleep(700);
    const mayaOnB = (await b.call('GET', '/api/parties')).items.find((c: any) => c.status === 'active' && c.name === 'Maya Lindqvist');
    ok(mayaOnB, 'A and B are connected again');
    const bkR = await a.call('POST', '/api/node/backups');
    const bundleR = JSON.stringify(await a.call('GET', `/api/node/backups/${bkR._id ?? bkR.id}/download`));
    const recordsOnA = countRecords(path.join(tmp, 'a'));
    const bkB = await b.call('POST', '/api/node/backups');
    const bundleB = JSON.stringify(await b.call('GET', `/api/node/backups/${bkB._id ?? bkB.id}/download`));
    await new Promise((r) => { A.proc.once('exit', r); A.proc.kill(); }); // A's server is gone
    const F = await startNode(4205, path.join(tmp, 'f'));
    extra.push(F.proc);
    const f = new Client('http://localhost:4205');
    const fToken = new URL(F.claimUrl).searchParams.get('token');
    const wrong = await f.call('POST', '/api/node/claim/restore', { token: fToken, kit, passphrase: 'not the passphrase', backup: bundleR }, [400]);
    ok(wrong.code === 'wrong_passphrase' && !(await f.call('GET', '/api/node/status')).claimed, 'a wrong passphrase is refused and the fresh node is unchanged');
    const mismatch = await f.call('POST', '/api/node/claim/restore', { token: fToken, kit, passphrase: 'correct horse battery', backup: bundleB }, [400]);
    ok(mismatch.code === 'backup_mismatch' && !(await f.call('GET', '/api/node/status')).claimed, "another node's backup is refused, nothing changed");
    const junk = await f.call('POST', '/api/node/claim/restore', { token: fToken, kit, passphrase: 'correct horse battery', backup: '{"hello":1}' }, [400]);
    ok(junk.code === 'not_a_backup', 'a file that isn’t a backup is refused');
    await f.call('POST', '/api/node/claim/restore', { token: 'ct_wrong', kit, passphrase: 'correct horse battery', backup: bundleR }, [401]);
    ok(true, 'restoring needs the claim link, like claiming');
    const restoredF = await f.call('POST', '/api/node/claim/restore', { token: fToken, kit, passphrase: 'correct horse battery', backup: bundleR });
    ok(restoredF.restored && restoredF.nodeId === kit.nodeId && restoredF.address === 'http://localhost:4205' && restoredF.files > 0, `the fresh node becomes Maya's Little Dipper at its new address (${restoredF.files} files)`);
    ok((await f.call('GET', '/api/owner')).name === 'Maya Lindqvist' && countRecords(path.join(tmp, 'f')) === recordsOnA, 'the owner is signed in, with every record back');
    ok((await f.call('GET', '/api/node')).recoveryKit.due === false, 'the restored node remembers its kit was saved');
    ok((await f.call('GET', '/api/node')).reconnect.some((x: any) => x.name === 'Muse'), 'after a restore, Home asks to reconnect the assistants whose sign-in moved on');
    await f.call('POST', '/api/node/claim/restore', { token: fToken, kit, passphrase: 'correct horse battery', backup: bundleR }, [401, 409]);
    ok(true, 'a node that was restored can’t be restored over again');
    let heard = false;
    for (let i = 0; i < 20 && !heard; i++) { await sleep(250); heard = (await b.call('GET', `/api/parties/${mayaOnB.id}`)).node?.url === 'localhost:4205'; }
    ok(heard, "B learns Maya's new address without a new invite");
    const afterRestore = await b.call('GET', `/api/parties/${mayaOnB.id}?sync=1`);
    ok(afterRestore.status === 'active' && !afterRestore.syncError && afterRestore.lastActivity, "after a full recovery, B still reads what Maya shares, signed with the same identity: no reconnecting");
    const hello = await b.call('POST', `/api/messages/conversations/${mayaOnB.id}`, { body: 'Welcome back' });
    ok(hello.status === 'delivered' && (await f.call('GET', '/api/messages/unread')).count >= 1, 'and B can message the restored node straight away');
    await new Promise((r) => { F.proc.once('exit', r); F.proc.kill(); });

    console.log('a service (Big Dipper) and feedback');
    // A real service built with the kit, the way Big Dipper is: Little Dipper connects to it and sends feedback.
    const { identityFromSecret } = await import('../../kit/protocol.js');
    const { createService, fastifyAdapter } = await import('../../kit/service.js');
    const Fastify = (await import('fastify')).default;
    const toService: any[] = [];
    const svcApp = Fastify({ bodyLimit: 8 * 1024 * 1024 });
    const svc = createService({
      identity: identityFromSecret('smoke-test-service-secret'), address: 'http://localhost:4210', displayName: 'Big Dipper', version: '0.0.1', acceptDelayMs: 200,
      capabilities: { async feedback({ caller, data }) { toService.push({ caller, data }); setTimeout(() => svc.sendMessage(caller, 'Thanks, filed as SMK-1.').catch(() => {}), 100); return { reference: 'SMK-1' }; } },
    });
    fastifyAdapter(svcApp, svc);
    await svcApp.listen({ port: 4210, host: '127.0.0.1' });
    try {
      const desc = await (await fetch('http://localhost:4210/.well-known/little-dipper')).json();
      ok(desc.kind === 'service' && desc.capabilities.join() === 'feedback' && desc.claimed, 'a service describes itself as a service, with what it offers');
      const H = await startNode(4207, path.join(tmp, 'h'), { LD_BIG_DIPPER_URL: 'http://localhost:4210' });
      extra.push(H.proc);
      const h = new Client('http://localhost:4207');
      await claim(h, H.claimUrl, 'Sam Rivera', new SoftKey());
      ok((await h.call('GET', '/api/big-dipper')).feedback === false, 'no feedback button before connecting to Big Dipper');
      const con = await h.call('POST', '/api/big-dipper/connect', { services: ['feedback'] }, [202]);
      let bd: any;
      for (let i = 0; i < 30; i++) { await sleep(150); bd = await h.call('GET', '/api/big-dipper'); if (bd.contact?.status === 'active') break; }
      ok(bd.contact?.status === 'active' && bd.feedback === true, 'the service accepts on its own, and the feedback button appears');
      const party = await h.call('GET', `/api/parties/${con.contactId}`);
      ok(party.type === 'organisation' && !party.share.basic, 'Big Dipper is an organisation, and gets no profile');
      await h.call('POST', '/api/big-dipper/feedback', { type: 'telepathy', comment: 'hi' }, [400]);
      await h.call('POST', '/api/big-dipper/feedback', { type: 'bug', comment: '   ' }, [400]);
      await h.call('POST', '/api/big-dipper/feedback', { type: 'bug', comment: 'x', screenshot: 'data:image/jpeg;base64,AAAA' }, [400]);
      const sent = await h.call('POST', '/api/big-dipper/feedback', {
        type: 'bug', comment: 'The calendar shows the wrong week', screenshot: 'data:image/png;base64,iVBORw0KGgo=',
        marks: [{ kind: 'pin', x: 10, y: 20, comment: 'here' }, { kind: 'laser', x: 1, y: 1 }], context: { route: '/admin/calendar', viewport: { w: 1440, h: 900 }, blurred: true },
      });
      const got = toService[0];
      ok(sent.reference === 'SMK-1' && got?.caller.address === 'http://localhost:4207' && got.data.comment === 'The calendar shows the wrong week', 'feedback reaches the service, signed by the node, and comes back with a reference');
      ok(got.data.marks.length === 1 && got.data.context.route === '/admin/calendar' && got.data.context.blurred === true && !JSON.stringify(got.data).includes('Sam Rivera'), 'only known marks travel, with where it happened and never the owner’s name');
      let thanks = false;
      for (let i = 0; i < 20 && !thanks; i++) { await sleep(150); thanks = (await h.call('GET', `/api/messages/conversations/${con.contactId}`)).items.some((m: any) => m.direction === 'in' && m.body === 'Thanks, filed as SMK-1.'); }
      ok(thanks, 'the service’s reply lands in Messages');
      ok((await h.call('GET', '/api/audit')).items.some((e: any) => e.action === 'bigdipper.feedback'), 'sending feedback is in the activity log');
      await h.call('PUT', '/api/big-dipper', { services: ['interface'] });
      await h.call('POST', '/api/big-dipper/feedback', { type: 'bug', comment: 'hi' }, [409]);
      ok((await h.call('GET', '/api/big-dipper')).feedback === false, 'turn Feedback off and the button goes, and sending is refused');
      await h.call('DELETE', `/api/federation/links/${party.node.linkId}`);
      ok((await h.call('GET', '/api/big-dipper')).feedback === false, 'disconnecting Big Dipper takes the button away');
      await new Promise((r) => { H.proc.once('exit', r); H.proc.kill(); });
    } finally {
      await svcApp.close();
    }

    console.log('the in-app assistant (a fake OpenAI-compatible model)');
    {
      // A stand-in model service: first it asks to add a pet, then, given the tool result, it answers.
      const seen: any[] = [];
      const fake = (await import('node:http')).createServer((req, res) => {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          if (req.method === 'GET' && req.url?.endsWith('/models')) {
            res.writeHead(req.headers.authorization === 'Bearer test-key-1234' ? 200 : 401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'fake-1', created: 2 }, { id: 'fake-0', created: 1 }] }));
            return;
          }
          const j = JSON.parse(body || '{}');
          seen.push({ auth: req.headers.authorization, path: req.url, body: j });
          if (req.headers.authorization !== 'Bearer test-key-1234') { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })); return; }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
          const last = j.messages[j.messages.length - 1];
          if (last.role === 'user') {
            send({ choices: [{ delta: { content: 'Let me add Juniper. ' } }] });
            send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'add_record', arguments: '{"kind":"pets",' } }] } }] });
            send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"data":{"name":"Juniper","species":"Dog"}}' } }] }, finish_reason: 'tool_calls' }] });
          } else {
            send({ choices: [{ delta: { content: 'Juniper is waiting for you in Review.' }, finish_reason: 'stop' }] });
          }
          send({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } });
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise<void>((r) => fake.listen(4211, r));
      try {
        const I = await startNode(4208, path.join(tmp, 'i'));
        extra.push(I.proc);
        const iu = new Client('http://localhost:4208');
        await claim(iu, I.claimUrl, 'Maya Lind', new SoftKey());
        const offered = await iu.call('POST', '/api/ai/providers/models', { provider: 'openai', baseUrl: 'http://localhost:4211/v1', apiKey: 'test-key-1234' });
        ok(offered.models.join() === 'fake-1,fake-0', 'a service lists its models, newest first, to pick from');
        await iu.call('POST', '/api/ai/providers/models', { provider: 'openai', baseUrl: 'http://localhost:4211/v1', apiKey: 'wrong-key-0000' }, [400]);
        await iu.call('POST', '/api/ai/models', { provider: 'openai', model: 'fake-1', apiKey: 'test-key-1234' }, [400]);
        await iu.call('POST', '/api/ai/models', { provider: 'openai', baseUrl: 'ftp://nope', model: 'fake-1', apiKey: 'test-key-1234' }, [400]);
        // The owner must choose what it sees and can change: no silent defaults.
        await iu.call('POST', '/api/ai/models', { provider: 'openai', baseUrl: 'http://localhost:4211/v1', model: 'fake-1', apiKey: 'test-key-1234', label: 'Fake' }, [400]);
        await iu.call('POST', '/api/ai/models', { provider: 'openai', baseUrl: 'http://localhost:4211/v1', model: 'fake-1', apiKey: 'test-key-1234', label: 'Fake', access: { everything: { includeSecret: false } } }, [400]);
        const m = await iu.call('POST', '/api/ai/models', { provider: 'openai', baseUrl: 'http://localhost:4211/v1', model: 'fake-1', apiKey: 'test-key-1234', label: 'Fake', access: { everything: { includeSecret: false }, write: 'suggest' } });
        ok(m.apiKey === '…1234' && !JSON.stringify(await iu.call('GET', '/api/ai/models')).includes('test-key'), 'a model is added, and its API key never comes back');
        ok(m.privacy.level === 'local' && m.privacy.goesTo === 'localhost' && m.privacy.does.startsWith('Suggests') && m.privacy.verifiedPrivate === false, 'each model says plainly where your words go and what it can do');
        const asParty = await iu.call('GET', `/api/parties/${m.assistant.id}`);
        ok(asParty.type === 'assistant' && asParty.share.write === 'suggest', 'the model is an assistant that suggests changes, managed on its page');
        await iu.call('PUT', '/api/ai/settings', { prompts: ['  '] }, [400]);
        const set = await iu.call('PUT', '/api/ai/settings', { instructions: 'I am paying off debt: look for ways to save.', prompts: ['Check my bills', { text: 'Write my résumé' }] });
        ok(set.prompts.length === 2 && set.prompts.every((p: any) => p.id.startsWith('prm_')) && (await iu.call('GET', '/api/ai/settings')).instructions.includes('paying off debt'), 'standing instructions and saved prompts are kept');
        ok((await iu.call('PATCH', `/api/ai/models/${m.id}`, { instructions: 'Answer in Spanish.' })).instructions === 'Answer in Spanish.', 'a model can have instructions of its own');
        const chat = await iu.call('POST', '/api/ai/chats', { model: m.id });
        const say = async (text: string, files: string[] = []) => {
          const r = await fetch(`http://localhost:4208/api/ai/chats/${chat.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:4208', cookie: [...iu.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ text, files, context: 'Pets' }) });
          return (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
        };
        const events = await say('Add my dog Juniper');
        const toolDone = events.find((e) => e.type === 'tool' && e.phase === 'done');
        ok(events.some((e) => e.type === 'text') && toolDone?.name === 'add_record' && toolDone.pending === true && toolDone.reviewIds?.length === 1 && events.at(-1).type === 'done', 'it streams its answer and runs the tool it asked for; the change waits in Review');
        ok(seen[0].body.messages[0].content.includes('paying off debt') && seen[0].body.messages[0].content.includes('Answer in Spanish.'), 'every model follows the standing instructions, plus its own');
        ok(seen[0].body.messages[0].role === 'system' && seen[0].body.tools.some((t: any) => t.function.name === 'add_record') && seen[1].body.messages.some((x: any) => x.role === 'tool' && x.tool_call_id === 'call_1'), 'the model gets the instructions and tools, then the tool result');
        ok((await iu.call('GET', '/api/reviews')).items.some((r: any) => r.data?.name === 'Juniper' || JSON.stringify(r).includes('Juniper')), 'the suggestion is in Review, from the assistant');
        const got = await iu.call('GET', `/api/ai/chats/${chat.id}`);
        ok(got.turns[1].followed?.model === 'Answer in Spanish.', 'each answer records the instructions it followed');
        ok(got.turns.length === 2 && got.turns[1].tools[0].pending && got.usage.input === 240 && got.title === 'Add my dog Juniper', 'the conversation is kept, with what it did and the tokens it used');
        await iu.call('PATCH', `/api/ai/models/${m.id}`, { apiKey: 'wrong-key' });
        const failed = await say('Hello again');
        ok(failed.some((e) => e.type === 'error' && e.code === 'model_auth') && (await iu.call('GET', `/api/ai/chats/${chat.id}`)).turns.at(-1).error, 'a refused key is said plainly, and kept in the conversation');
        const appKey = (await iu.call('POST', '/api/keys', { name: 'script', scopes: ['records:read'] })).secret;
        const asApp = await fetch('http://localhost:4208/api/ai/models', { headers: { authorization: `Bearer ${appKey}` } });
        ok(asApp.status === 401 || asApp.status === 403, 'only the owner, signed in, can see or use AI models');
        await iu.call('DELETE', `/api/ai/models/${m.id}`);
        ok((await say('Still there?')).some((e) => e.type === 'error' && e.code === 'model_removed'), 'a removed model can’t be talked to');
        await new Promise((r) => { I.proc.once('exit', r); I.proc.kill(); });
      } finally {
        fake.close();
      }
    }

    console.log('importing people from a contacts file');
    {
      const K = await startNode(4209, path.join(tmp, 'k'));
      extra.push(K.proc);
      const ku = new Client('http://localhost:4209');
      await claim(ku, K.claimUrl, 'Maya Lind', new SoftKey());
      const vcf = [
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:Ana Ruiz', 'N:Ruiz;Ana;;;', 'EMAIL:ana@example.com', 'TEL;TYPE=CELL:(503) 555-0101', 'BDAY:1988-02-03', 'CATEGORIES:myContacts,Friends', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:Ana Ruiz', 'TEL:503-555-0101', 'ORG:Acme Corp', 'TITLE:Designer', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:Dan Ortiz', 'EMAIL:dan@acme.com', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:Rosa Hollings', 'ADR;TYPE=HOME:;;12 Oak St;Portland;OR;97201;United States', 'CATEGORIES:Family', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:2.1', 'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Jos=C3=A9 Mu=C3=B1oz', 'TEL;CELL:5035550177', 'PHOTO;ENCODING=BASE64;JPEG:/9j/4AAQ', ' AAAQ', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'EMAIL:noreply@shop.example', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:Joe Plumbing', 'ORG:Joe Plumbing', 'X-ABShowAs:COMPANY', 'TEL:503-555-0123', 'END:VCARD',
      ].join('\r\n');
      const cookie = [...ku.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const up = async (body: string, who = cookie) => fetch('http://localhost:4209/api/imports/contacts?name=c.vcf', { method: 'POST', headers: { origin: 'http://localhost:4209', 'content-type': 'text/vcard', cookie: who }, body });
      ok((await up(vcf, '')).status === 401, 'only the signed-in owner can open a contacts file');
      ok((await up('hello')).status === 400, 'a file with no contacts is turned away');
      const opened = await (await up(vcf)).json() as any;
      ok(opened.summary.cards === 7 && opened.summary.duplicates === 1 && opened.summary.businesses === 1, 'the file is counted: cards, duplicates, businesses');
      ok(opened.summary.labels.some((l: any) => l.name === 'Friends') && !opened.summary.labels.some((l: any) => /mycontacts/i.test(l.name)), 'labels come through, without the ones exports add on their own');
      const clean = opened.presets.find((p: any) => p.id === 'clean').rules;
      ok(clean.relations.Friends === 'friend' && clean.relations.Family === 'other_family', 'labels like Friends and Family are read as relations');
      const rules = { ...clean, companies: [{ match: 'acme.com', relation: 'colleague' }] };
      const plan = await ku.call('POST', `/api/imports/${opened.id}/plan`, { rules });
      const g = (id: string) => plan.groups.find((x: any) => x.id === id);
      ok(g('merge')?.names[0] === 'Ana Ruiz (2 cards)', 'the plan combines duplicate cards');
      ok(g('relation:colleague')?.names.includes('Dan Ortiz'), 'an email at a company domain makes a colleague');
      ok(g('sort')?.names.includes('José Muñoz'), 'someone with no label waits to be sorted (and an old-style name is decoded)');
      ok(g('skip:email_only') || g('skip:no_name'), 'a card that is only an email is left out');
      ok(g('skip:business')?.names.includes('Joe Plumbing'), 'businesses are left out unless asked for');
      await ku.call('POST', `/api/imports/${opened.id}/plan`, { rules: { ...rules, relations: { Friends: 'bestie' } } }, [400]);
      await ku.call('POST', `/api/imports/${opened.id}/rules`, { text: 'only friends', model: 'aim_nope' }, [404]);
      const before = (await ku.call('GET', '/api/parties')).items.length;
      const done = await ku.call('POST', `/api/imports/${opened.id}/run`, { rules });
      ok(done.counts.people === 4 && done.counts.relationships === 3 && done.counts.organisations === 1, 'the import adds the people, how you know them, and where they work');
      const parties = (await ku.call('GET', '/api/parties')).items;
      const ana = parties.find((p: any) => p.name === 'Ana Ruiz');
      ok(ana && ana.methods.length === 2 && ana.birthDate === '1988-02-03' && ana.affiliations.length === 1, 'a combined person keeps every detail once, with their workplace');
      ok(parties.find((p: any) => p.name === 'Rosa Hollings')?.methods[0]?.value?.country === 'US', 'a postal address’s country is read');
      const rels = (await ku.call('GET', '/api/data/relationships')).items;
      ok(rels.some((r: any) => r.title === 'Ana Ruiz (Friend)'), 'Relationships entries say how you know them');
      await ku.call('POST', `/api/imports/${opened.id}/run`, { rules }, [404]);
      // Importing the same file again fills in, it doesn't duplicate.
      const again = await (await up(vcf)).json() as any;
      ok(again.summary.alreadyHere >= 4, 'a second import sees who is already here');
      const second = await ku.call('POST', `/api/imports/${again.id}/run`, { rules });
      ok(second.counts.people === 0, 'and adds no one twice');
      await ku.call('POST', `/api/imports/${second.id}/undo`);
      const undone = await ku.call('POST', `/api/imports/${opened.id}/undo`);
      ok(undone.relationships === 3 && undone.kept.length === 0, 'undo takes the import back');
      ok((await ku.call('GET', '/api/parties')).items.length === before, 'and everyone it added is gone');
      await ku.call('POST', `/api/imports/${opened.id}/undo`, undefined, [400]);
      ok((await ku.call('GET', '/api/imports')).imports.every((i: any) => i.undoneAt), 'past imports show they were undone');
      await new Promise((r) => { K.proc.once('exit', r); K.proc.kill(); });
    }

    console.log('preset claim code');
    // Railway's template sets LD_CLAIM_TOKEN; the owner may claim days later, after restarts.
    const preset = 'rw' + crypto.randomBytes(16).toString('hex');
    const gDir = path.join(tmp, 'g');
    let G = await startNode(4206, gDir, { LD_CLAIM_TOKEN: preset });
    extra.push(G.proc);
    ok(new URL(G.claimUrl).searchParams.get('token') === preset, 'the node uses the claim code the installer set');
    await new Promise((r) => { G.proc.once('exit', r); G.proc.kill(); });
    const gdb = new Database(path.join(gDir, 'little-dipper.db'));
    gdb.prepare("UPDATE nodes SET doc = json_set(doc, '$.claimTokenExpiresAt', '2020-01-01T00:00:00.000Z')").run(); // as if it had lapsed
    gdb.close();
    G = await startNode(4206, gDir, { LD_CLAIM_TOKEN: preset });
    extra.push(G.proc);
    const g = new Client('http://localhost:4206');
    ok((await g.call('POST', '/api/node/claim', { token: preset })).setupSession, 'after a restart the same code still claims it, pasted on its own');
    await new Promise((r) => { G.proc.once('exit', r); G.proc.kill(); });
    console.log('\nAll good.');
  } finally {
    A.proc.kill(); B.proc.kill();
    for (const p of extra) p.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
