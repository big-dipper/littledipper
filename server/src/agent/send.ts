/**
 * Sending a request for the owner, from the node itself: never the assistant, never the owner's browser.
 *
 * Guardrails: HTTPS only, on 443 or 8443. The node looks the address up itself, refuses anything private, local or
 * cloud-internal (IPv4 and IPv6), and connects to the very address it checked, so a second lookup can't swap it.
 * No redirects are followed: the Location goes back to the assistant. No cookies are kept. At most 64 KB goes out
 * and 256 KB comes back, in 15 seconds, text only.
 */
import dns from 'node:dns/promises';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import { VERSION } from '../config.js';

export const MAX_OUT = 64 * 1024;
export const MAX_IN = 256 * 1024;
const TIMEOUT_MS = 15_000;
/** Tests only: lets requests go to this machine over plain HTTP. */
const allowLocal = () => process.env.LD_AGENT_ALLOW_LOCAL === '1';

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32], ['100::', 64]] as const) blocked.addSubnet(a, p, 'ipv6');

export function privateAddress(ip: string) {
  if (net.isIPv6(ip)) {
    const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return blocked.check(ip, 'ipv4');
}

export class SendError extends Error { constructor(public code: string, msg: string) { super(msg); } }

/** Is this an address the node may send to? Throws with the reason. */
export function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SendError('bad_url', 'That isn’t a web address.'); }
  const local = allowLocal() && ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new SendError('https_only', 'Only https:// addresses.');
  if (u.username || u.password) throw new SendError('bad_url', 'No user names or passwords in the address.');
  const port = u.port ? Number(u.port) : 443;
  if (![443, 8443].includes(port) && !local) throw new SendError('port_not_allowed', 'Only the usual web ports (443 or 8443).');
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) {
    if (!local) throw new SendError('ip_address', 'Use the site’s name, not a numeric address.');
  } else if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) && !local) throw new SendError('bad_url', 'That isn’t a public web address.');
  u.hash = '';
  return u;
}

/** Look it up once, refuse private addresses, and return the address to connect to. */
async function resolve(host: string): Promise<{ address: string; family: 4 | 6 }> {
  if (allowLocal() && ['localhost', '127.0.0.1'].includes(host)) return { address: '127.0.0.1', family: 4 };
  let all: { address: string; family: number }[];
  try { all = await dns.lookup(host, { all: true, verbatim: true }); } catch { throw new SendError('not_found', `${host} couldn’t be found.`); }
  if (!all.length) throw new SendError('not_found', `${host} couldn’t be found.`);
  if (all.some((a) => privateAddress(a.address))) throw new SendError('private_address', `${host} points to a private or internal address, so the node won’t send there.`);
  return all[0] as { address: string; family: 4 | 6 };
}

export type Sent = { status: number; headers: Record<string, string>; body: Buffer; truncated: boolean; contentType: string };

export async function send(o: { method: string; url: URL; headers: Record<string, string>; body: Buffer | null }): Promise<Sent> {
  if (o.body && o.body.length > MAX_OUT) throw new SendError('too_large', `At most ${MAX_OUT / 1024} KB can be sent.`);
  const { address, family } = await resolve(o.url.hostname);
  const lib = o.url.protocol === 'http:' ? http : https;
  return new Promise<Sent>((done, fail) => {
    const req = lib.request({
      method: o.method, hostname: o.url.hostname, port: o.url.port || (o.url.protocol === 'http:' ? 80 : 443), path: o.url.pathname + o.url.search,
      servername: net.isIP(o.url.hostname) ? undefined : o.url.hostname,
      // Connect to the address that was checked, and only that one.
      lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => (opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family))) as unknown as net.LookupFunction,
      headers: { 'user-agent': `LittleDipper/${VERSION} (+https://thebigdipper.org/agents)`, accept: 'text/html, application/json, text/plain;q=0.9, */*;q=0.1', ...o.headers, ...(o.body ? { 'content-length': String(o.body.length) } : {}) },
      timeout: TIMEOUT_MS,
    }, (res) => {
      const chunks: Buffer[] = []; let n = 0, truncated = false;
      res.on('data', (c: Buffer) => {
        if (n >= MAX_IN) { truncated = true; res.destroy(); return; }
        const take = c.subarray(0, MAX_IN - n); n += take.length; chunks.push(take);
        if (take.length < c.length) { truncated = true; res.destroy(); }
      });
      const finish = () => done({
        status: res.statusCode ?? 0, body: Buffer.concat(chunks), truncated, contentType: String(res.headers['content-type'] ?? ''),
        headers: Object.fromEntries(['content-type', 'location', 'retry-after', 'content-language'].filter((h) => res.headers[h]).map((h) => [h, String(res.headers[h])])),
      });
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', () => finish());
    });
    req.on('timeout', () => req.destroy(new SendError('timeout', 'The site took too long to answer.')));
    req.on('error', (e) => fail(e instanceof SendError ? e : new SendError('failed', `Couldn’t reach ${o.url.hostname}: ${e.message}`)));
    if (o.body) req.write(o.body);
    req.end();
  });
}

/** What came back, as text an assistant can read: HTML becomes plain text with its links; other text is kept as is. */
export function readable(s: Sent): string | null {
  const t = s.contentType.toLowerCase();
  const text = s.body.toString('utf8');
  if (t.includes('html')) {
    return text
      .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => `${inner} (${href})`)
      .replace(/<(br|p|div|li|tr|h[1-6]|section|article|header|footer)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  }
  if (t.startsWith('text/') || t.includes('json') || t.includes('xml') || t.includes('x-www-form-urlencoded') || !t) return text;
  return null;
}

/** Whether a site says it checks agent IDs (GET /.well-known/agent-id), remembered for a day. */
const checks = new Map<string, { yes: boolean; at: number }>();
export async function siteChecksAgentIds(origin: URL): Promise<boolean> {
  const key = origin.host;
  const c = checks.get(key);
  if (c && Date.now() - c.at < 86400_000) return c.yes;
  let yes = false;
  try {
    const r = await send({ method: 'GET', url: new URL('/.well-known/agent-id', origin), headers: { accept: 'application/json' }, body: null });
    const j = r.status === 200 ? JSON.parse(r.body.toString('utf8')) as { version?: number; checks?: string[] } : null;
    yes = !!j && j.version === 1 && Array.isArray(j.checks) && j.checks.includes('web-bot-auth');
  } catch { yes = false; }
  checks.set(key, { yes, at: Date.now() });
  return yes;
}
