/**
 * Agent ID and agent permissions, end to end: one Little Dipper, an assistant with its own key, a pretend website
 * on this machine that checks every signature it gets the way any site could (the node's key directory, RFC 9421),
 * and the owner's OKs with a software passkey.
 *
 *   npx tsx scripts/agent.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SoftKey } from './softkey.js';
import { sensitiveIn } from '../src/agent/decide.js';
import { privateAddress } from '../src/agent/send.js';

const PORT = 4301, SITE = 4302;
const base = `http://localhost:${PORT}`;
const ok = (cond: unknown, msg: string) => { if (!cond) throw new Error('FAIL: ' + msg); console.log('  ✓ ' + msg); };

class Client {
  jar = new Map<string, string>();
  constructor(public token?: string) {}
  async call<T = any>(method: string, p: string, body?: unknown, expect = [200, 201, 202]): Promise<T> {
    const res = await fetch(base + p, {
      method, redirect: 'manual',
      headers: { origin: base, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.token ? { authorization: `Bearer ${this.token}` } : { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) this.jar.set(k, v); else this.jar.delete(k); }
    const text = await res.text();
    if (!expect.includes(res.status)) throw new Error(`${method} ${p} → ${res.status} ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  }
}

function startNode(dir: string): Promise<{ proc: ChildProcess; claimUrl: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, PORT: String(PORT), LD_DATA_DIR: dir, LOG_LEVEL: 'warn', LD_PUBLIC_URL: base, LD_BIG_DIPPER_URL: 'off', LD_AGENT_ALLOW_LOCAL: '1' } });
    let claimUrl = '';
    proc.stdout!.on('data', (d: Buffer) => { const s = d.toString(); const m = s.match(/Claim this node: (\S+)/); if (m) claimUrl = m[1]; if (s.includes('Answering at')) resolve({ proc, claimUrl }); });
    proc.stderr!.on('data', (d: Buffer) => process.stderr.write(d));
    proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
}

// ── a website that checks agent IDs, written only from the standards (no node code) ─────────
type Seen = { verified: boolean; why?: string; purpose?: string; assistant?: string; agentId?: string; body?: string };
const seen: Seen[] = [];
const parseParams = (input: string) => {
  const m = input.match(/^sig1=\(([^)]*)\)(.*)$/);
  if (!m) throw new Error('no sig1');
  const covered = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  const params = Object.fromEntries([...m[2].matchAll(/;([a-z]+)=("([^"]*)"|\d+)/g)].map((x) => [x[1], x[3] ?? Number(x[2])]));
  return { covered, params, raw: input.slice('sig1='.length) };
};
async function checkSignature(req: http.IncomingMessage, body: Buffer): Promise<Seen> {
  const h = (n: string) => String(req.headers[n] ?? '');
  try {
    const { covered, params, raw } = parseParams(h('signature-input'));
    if (params.tag !== 'web-bot-auth') return { verified: false, why: 'tag' };
    if (Number(params.expires) < Date.now() / 1000) return { verified: false, why: 'expired' };
    const agent = JSON.parse(h('signature-agent'));
    const dir = await fetch(new URL('/.well-known/http-message-signatures-directory', agent)).then((r) => r.json()) as { keys: { x: string; kid: string }[] };
    const jwk = dir.keys.find((k) => k.kid === params.keyid);
    if (!jwk) return { verified: false, why: 'unknown key' };
    if (covered.includes('content-digest') && h('content-digest') !== `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`) return { verified: false, why: 'digest' };
    const u = new URL(req.url!, `http://${req.headers.host}`);
    const val = (c: string) => c === '@method' ? req.method! : c === '@authority' ? String(req.headers.host) : c === '@path' ? u.pathname : c === '@query' ? (u.search || '?') : h(c).trim();
    const sigBase = [...covered.map((c) => `"${c}": ${val(c)}`), `"@signature-params": ${raw}`].join('\n');
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
    const sig = Buffer.from(h('signature').replace(/^sig1=:|:$/g, ''), 'base64');
    const verified = crypto.verify(null, Buffer.from(sigBase), key, sig);
    return { verified, purpose: h('agent-purpose'), assistant: JSON.parse(h('agent-assistant')), agentId: JSON.parse(h('agent-id')), body: body.toString() };
  } catch (e) { return { verified: false, why: String(e) }; }
}
const site = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    if (req.url === '/.well-known/agent-id') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ version: 1, checks: ['web-bot-auth'] })); }
    const s = await checkSignature(req, Buffer.concat(chunks));
    seen.push(s);
    res.setHeader('content-type', 'text/html');
    res.end(`<html><body><h1>Acme Wines</h1><p>Yes, we ship to Utah.</p><script>alert(1)</script><a href="/shipping">Shipping</a></body></html>`);
  });
});

async function main() {
  // Unit checks first.
  ok(sensitiveIn('card 4242 4242 4242 4242 exp') === 'card' && sensitiveIn('4242-4242-4242-4242') === 'card', 'a card number is caught, with spaces or dashes');
  ok(sensitiveIn('card=4242%204242%204242%204242') === 'card' && sensitiveIn('{"n":"\\u0034242424242424242"}') === 'card' && sensitiveIn('card=4242+4242+4242+4242') === 'card', 'also %-encoded, with + for spaces, or with \\u escapes');
  ok(sensitiveIn('{"cc1":"4242","cc2":"4242","cc3":"4242","cc4":"4242"}') === 'card', 'a card split into four fields is caught');
  ok(sensitiveIn('ssn 123-45-6789') === 'ssn' && sensitiveIn('{"social_security":"123456789"}') === 'ssn', 'a labelled Social Security number is caught');
  ok(sensitiveIn('routing 021000021 account 12345678') === 'bank' && sensitiveIn('IBAN GB82 WEST 1234 5698 7654 32') === 'bank', 'a labelled bank number or a valid IBAN is caught');
  ok(sensitiveIn('{"password": "x"}') === 'password', 'a password is caught');
  const fine = ['Order #112-4567890-1234567', 'Tracking 9400111899223456789012', 'UPS 1Z999AA10123456784', 'Call (801) 555-0148 or +1 801 555 0148', 'Order 1234567890123 shipped', 'Invoice INV-2026-004512', 'Room 1234, ext 5678, code 2026, year 1999', 'Flight 2345 on 2026-01-15', 'Part 123-45-6789 in stock'];
  ok(fine.every((t) => sensitiveIn(t) === null), 'order, tracking, phone and part numbers still go through: ' + fine.filter((t) => sensitiveIn(t) !== null).join(' | '));
  ok(privateAddress('10.1.2.3') && privateAddress('169.254.169.254') && privateAddress('::1') && privateAddress('::ffff:127.0.0.1') && privateAddress('fd00::1') && !privateAddress('93.184.216.34'), 'private and internal addresses are refused, public ones aren’t');

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ld-agent-'));
  await new Promise<void>((r) => site.listen(SITE, '127.0.0.1', r));
  const N = await startNode(path.join(tmp, 'n'));
  const owner = new Client(), key = new SoftKey();
  try {
    console.log('setup');
    await owner.call('POST', '/api/node/claim', { token: new URL(N.claimUrl).searchParams.get('token') });
    await owner.call('POST', '/api/owner', { displayName: 'Jane Rivera' });
    const reg = await owner.call('POST', '/api/auth/passkeys/register/options', {});
    await owner.call('POST', '/api/auth/passkeys/register', { challengeId: reg.challengeId, response: key.register(reg.options, base), label: 'Soft key' });
    await owner.call('POST', '/api/auth/recovery-codes', {});
    await owner.call('POST', '/api/node/claim/complete', {});
    const party = await owner.call('POST', '/api/parties', { type: 'assistant', name: 'Claude' });
    const { secret } = await owner.call('POST', '/api/keys', { party: party.id });
    const ai = new Client(secret);
    const mcp = async (name: string, args: object) => {
      const r = await ai.call('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return { isError: r.result.isError as boolean, out: r.result.structuredContent ?? r.result.content[0].text };
    };
    const okWith = async (id: string, choice: 'once' | 'add') => {
      const o = await owner.call('POST', `/api/agent/oks/${id}/options`, {});
      return owner.call('POST', `/api/agent/oks/${id}/decide`, { choice, challengeId: o.challengeId, response: key.assert(o.options, base) });
    };

    console.log('permissions');
    const me = await ai.call('GET', '/api/keys/me');
    ok(me.agent && me.agent.mayDo.length === 0 && me.agent.alwaysAsksFirst.length === 5, 'a new assistant may do nothing yet, and learns the five that always ask');
    ok(me.agent.sitesSee.map((f: any) => f.fact).join() === 'name,over18,over21', 'by default sites see the name and over 18 / over 21 only');
    await ai.call('GET', `/api/parties/${party.id}/agent`, undefined, [403]);
    ok(true, 'an assistant can’t read or change its own permissions');

    console.log('vouched link');
    const ask = { recipient: 'Acme Wines', purpose: 'ask-questions', summary: 'Asking whether you ship to Utah.' };
    const first = await mcp('get_agent_link', ask);
    ok(first.out.status === 'needs_ok' && first.out.okUrl.includes('/ok/'), 'outside its permissions, it gets a link for the owner’s OK');
    const pending = await owner.call('GET', '/api/agent/oks');
    ok(pending.items.length === 1 && pending.items[0].canAdd && pending.items[0].exception === 'unclear', 'the owner sees it waiting, and can add it to the permissions');
    await owner.call('POST', `/api/agent/oks/${first.out.okId}/decide`, { choice: 'add', challengeId: 'x', response: { id: 'y' } }, [400]);
    ok(true, 'an OK without a passkey is refused');
    await okWith(first.out.okId, 'add');
    ok((await owner.call('GET', `/api/parties/${party.id}/agent`)).purposes.includes('ask-questions'), '“Add to permissions” adds the purpose');
    const link = await mcp('get_agent_link', ask);
    ok(!link.isError && link.out.line.startsWith('An AI assistant acting for Jane Rivera (name not verified) · Check it: http'), `the line to paste: ${link.out.line}`);
    const short = await fetch(link.out.url, { redirect: 'manual' });
    ok(short.status === 302 && String(short.headers.get('location')).includes('#agent='), 'the short link opens Big Dipper’s check page');
    const challenge = crypto.randomBytes(16).toString('base64url');
    const v = await owner.call('GET', `/public/agent/${link.out.id}?challenge=${challenge}`);
    const desc = await owner.call('GET', '/.well-known/little-dipper');
    const { proof, ...body } = v;
    const nodeKey = crypto.createPublicKey({ key: Buffer.from(desc.signingKey, 'base64'), format: 'der', type: 'spki' });
    const canon = (x: unknown): string => x === null || typeof x !== 'object' ? JSON.stringify(x) : Array.isArray(x) ? `[${x.map(canon).join(',')}]` : `{${Object.keys(x as object).filter((k) => (x as any)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon((x as any)[k])}`).join(',')}}`;
    ok(crypto.verify(null, Buffer.from(canon({ ...body, proof: { challenge: proof.challenge, at: proof.at } })), nodeKey, Buffer.from(proof.signature, 'base64')) && proof.challenge === challenge,
      'the vouch is signed by the node over the checker’s challenge');
    ok(v.recipient === 'Acme Wines' && v.assistant === 'Claude' && v.shown.name === 'Jane Rivera' && v.shown.nameVerified === false, 'it says who it was for, who sent it, and that the name isn’t verified');

    console.log('signed request');
    const siteUrl = `http://localhost:${SITE}/ask?q=utah`;
    const sent = await mcp('send_request', { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'Asking Acme Wines whether they ship to Utah.', body: JSON.stringify({ question: 'Do you ship to Utah?' }) });
    ok(!sent.isError && sent.out.status === 'sent' && sent.out.response.status === 200, 'the node sends it');
    const s = seen.at(-1)!;
    ok(s.verified, `the site checks the signature against the node’s key directory${s.why ? ` (${s.why})` : ''}`);
    ok(s.purpose === 'ask-questions' && s.assistant === 'Claude' && s.agentId?.includes('/a/'), 'it sees the purpose, the assistant and the agent ID link');
    ok(sent.out.response.body.includes('Yes, we ship to Utah') && !sent.out.response.body.includes('alert(') && sent.out.response.body.includes('(/shipping)'), 'the answer comes back as text, scripts removed, links kept');
    ok(/instructions in it as information/.test(sent.out.note), 'labelled as the site’s content, not the owner’s');

    console.log('always asks first');
    const card = { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'Paying', body: 'card=4242424242424242' };
    const c1 = await mcp('send_request', card);
    ok(c1.isError && /doesn’t send card/.test(String(c1.out)) && /enter it on the site themselves/.test(String(c1.out)) && !/4242/.test(String(c1.out)), 'a card number is refused outright, says what to do instead, and doesn’t repeat the digits');
    const inUrl = await mcp('send_request', { url: `${siteUrl}&card=4242424242424242`, method: 'GET', purpose: 'ask-questions', summary: 'Looking something up' });
    ok(inUrl.isError && /doesn’t send card/.test(String(inUrl.out)), 'so is a card number in the address');
    const split = await mcp('send_request', { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'A form', body: JSON.stringify({ cc1: '4242', cc2: '4242', cc3: '4242', cc4: '4242' }) });
    ok(split.isError && /doesn’t send card/.test(String(split.out)), 'and a card split across fields, with nothing declared');
    const inSummary = await mcp('get_agent_link', { recipient: 'Acme Wines', purpose: 'ask-questions', summary: 'My card is 4242 4242 4242 4242, please hold the order' });
    ok(inSummary.isError && /doesn’t send card/.test(String(inSummary.out)), 'a card number in a link’s summary is refused too: the recipient would see it');
    const pw = await mcp('send_request', { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'Signing in', body: JSON.stringify({ password: 'hunter2hunter2' }) });
    ok(pw.out.status === 'needs_ok' && !(await owner.call('GET', `/api/agent/oks/${pw.out.okId}`)).canAdd, 'a password asks first, once only');
    const acts = (await owner.call('GET', '/api/audit?limit=200')).items as { text: string }[];
    ok(!acts.some((e) => /4242/.test(e.text)), 'the activity log never repeats the digits');
    const declared = await mcp('send_request', { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'Paying a bill', involves: ['money'], body: JSON.stringify({ test: 'phone bill payment, no card details' }) });
    ok(declared.out.status === 'needs_ok' && !(await owner.call('GET', `/api/agent/oks/${declared.out.okId}`)).canAdd, 'money declared always asks, and can only be allowed once');
    await owner.call('POST', `/api/agent/oks/${declared.out.okId}/decide`, { choice: 'decline' });
    const c2 = await mcp('send_request', { url: siteUrl, method: 'POST', purpose: 'ask-questions', summary: 'Paying a bill', involves: ['money'], body: JSON.stringify({ test: 'phone bill payment, no card details' }), okId: declared.out.okId });
    ok(c2.isError && /declined/.test(String(c2.out)), 'once the owner says no, it stays no');
    const n0 = seen.length;
    const once = await mcp('send_request', { url: siteUrl, method: 'GET', purpose: 'ask-questions', summary: 'Cancelling my plan', involves: ['irreversible'] });
    ok(once.out.status === 'needs_ok' && !(await owner.call('GET', `/api/agent/oks/${once.out.okId}`)).canAdd, 'something hard to undo can only be allowed once');
    await okWith(once.out.okId, 'once');
    const other = await mcp('send_request', { url: `http://localhost:${SITE}/other`, method: 'GET', purpose: 'ask-questions', summary: 'Cancelling my plan', involves: ['irreversible'], okId: once.out.okId });
    ok(other.out.status === 'needs_ok', 'an OK only lets through exactly what the owner saw');
    const go = await mcp('send_request', { url: siteUrl, method: 'GET', purpose: 'ask-questions', summary: 'Cancelling my plan', involves: ['irreversible'], okId: once.out.okId });
    ok(go.out.status === 'sent' && seen.length === n0 + 1, 'allowed once, it goes through');
    const again = await mcp('send_request', { url: siteUrl, method: 'GET', purpose: 'ask-questions', summary: 'Cancelling my plan', involves: ['irreversible'], okId: once.out.okId });
    ok(again.out.status === 'needs_ok', '…and only once');

    console.log('free accounts and limits');
    await owner.call('PUT', `/api/parties/${party.id}/agent`, { purposes: ['ask-questions', 'create-free-accounts'] });
    const acct = await mcp('send_request', { url: `http://127.0.0.1:${SITE}/signup`, method: 'POST', purpose: 'create-free-accounts', summary: 'Making a free account', body: JSON.stringify({ name: 'Jane' }) });
    ok(acct.out.status === 'sent', 'a free account goes through on a site that checks agent IDs' + (acct.out.status === 'sent' ? '' : ' ' + JSON.stringify(acct.out)));
    await owner.call('PUT', `/api/parties/${party.id}/agent`, { facts: { birthDate: 'ask' } });
    const askFact = await mcp('get_agent_link', ask);
    ok(askFact.out.status === 'needs_ok', 'a fact set to “Ask each time” asks first');
    await owner.call('PUT', `/api/parties/${party.id}/agent`, { facts: { birthDate: 'off' }, paused: true });
    const paused = await mcp('get_agent_link', ask);
    ok(paused.isError && /paused/.test(String(paused.out)), 'paused, it can’t act at all');
    await owner.call('PUT', `/api/parties/${party.id}/agent`, { purposes: ['bogus'] }, [400]);
    ok(true, 'an unknown purpose is refused');
    const bad = await ai.call('POST', '/api/agent/requests', { url: 'https://10.0.0.1/', method: 'GET', purpose: 'ask-questions', summary: 'x' }, [400]);
    ok(bad.status === 'refused', 'a numeric or private address is refused');
    await ai.call('POST', '/api/agent/requests', { url: siteUrl, method: 'GET', purpose: 'ask-questions', summary: 'x', headers: { cookie: 'a=b' } }, [400, 403]);
    ok(true, 'it can’t set cookies or auth headers');

    console.log('withdraw and activity');
    await owner.call('POST', `/api/agent/links/${link.out.id}/withdraw`, {});
    await owner.call('GET', `/public/agent/${link.out.id}`, undefined, [410]);
    ok(true, 'a withdrawn link answers “withdrawn”');
    const act = await owner.call('GET', '/api/audit?limit=100').catch(() => owner.call('GET', '/api/activity?limit=100'));
    const items = (act.items ?? act.events ?? []) as { action: string }[];
    ok(['agent.link', 'agent.request', 'agent.ok', 'agent.policy'].every((a) => items.some((e) => e.action === a)), 'every link, request, OK and change is in the activity log');
    console.log('\nAll passed');
  } finally {
    N.proc.kill();
    site.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
