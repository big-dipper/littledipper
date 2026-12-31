/**
 * Signing requests the node sends for the owner: HTTP Message Signatures (RFC 9421, a finished standard) with
 * Content-Digest (RFC 9530), in the shape Web Bot Auth uses (draft-meunier-web-bot-auth-architecture and
 * draft-meunier-http-message-signatures-directory: drafts, so their exact header forms live here and nowhere else).
 *
 * The key is the node's own Ed25519 identity key, the one its ID is made from. The purpose, the assistant and the
 * agent ID link are covered by the signature, so none of them can be swapped on the way.
 */
import crypto from 'node:crypto';
import { ctx } from '../ctx.js';

/** Bumped when the covered components or header forms change; checkers accept older ones for 6 months. */
export const SIGNATURE_PROFILE = 'ld-agent-1';
export const LIFETIME_S = 300;
export const TAG = 'web-bot-auth';

const rawPublicKey = (spkiB64: string) => Buffer.from(spkiB64, 'base64').subarray(-32);

/** The node key as a JWK, and its RFC 7638 thumbprint (the keyid). */
export function nodeJwk() {
  const x = rawPublicKey(ctx.keys.signing.publicKey).toString('base64url');
  const kid = crypto.createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');
  return { kty: 'OKP', crv: 'Ed25519', x, kid, use: 'sig' };
}

const privateKey = () => crypto.createPrivateKey({ key: Buffer.from(ctx.keys.signing.privateKey, 'base64'), format: 'der', type: 'pkcs8' });

export const contentDigest = (body: Buffer) => `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`;

/** An sf-string: quotes and backslashes escaped; anything outside printable ASCII is refused by the caller. */
export const sfString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export const asciiOnly = (s: string) => s.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');

type Components = { method: string; url: URL; headers: Record<string, string> };

function componentValue(name: string, c: Components) {
  switch (name) {
    case '@method': return c.method.toUpperCase();
    case '@authority': return c.url.host.toLowerCase();
    case '@path': return c.url.pathname || '/';
    case '@query': return c.url.search || '?';
    default: {
      const v = c.headers[name];
      if (v === undefined) throw new Error(`missing header ${name}`);
      return v.trim();
    }
  }
}

/** The signature base, RFC 9421 §2.5. */
export function signatureBase(covered: string[], params: string, c: Components) {
  return [...covered.map((n) => `"${n}": ${componentValue(n, c)}`), `"@signature-params": ${params}`].join('\n');
}

/**
 * The headers to add to a request: Signature-Agent, Agent-Purpose, Agent-Assistant, Agent-ID, Content-Digest (with
 * a body), Signature-Input and Signature.
 */
export function signRequest(o: { method: string; url: URL; body: Buffer | null; agent: string; purpose: string; assistant: string; agentId: string; now?: number }) {
  const headers: Record<string, string> = {
    'signature-agent': sfString(o.agent),
    'agent-purpose': o.purpose,
    'agent-assistant': sfString(asciiOnly(o.assistant)),
    'agent-id': sfString(o.agentId),
  };
  if (o.body?.length) headers['content-digest'] = contentDigest(o.body);
  const covered = ['@method', '@authority', '@path', '@query', ...(headers['content-digest'] ? ['content-digest'] : []), 'signature-agent', 'agent-purpose', 'agent-assistant', 'agent-id'];
  const created = Math.floor((o.now ?? Date.now()) / 1000);
  const nonce = crypto.randomBytes(16).toString('base64url');
  const params = `(${covered.map((n) => `"${n}"`).join(' ')});created=${created};expires=${created + LIFETIME_S};nonce="${nonce}";keyid="${nodeJwk().kid}";alg="ed25519";tag="${TAG}"`;
  const base = signatureBase(covered, params, { method: o.method, url: o.url, headers });
  const sig = crypto.sign(null, Buffer.from(base), privateKey()).toString('base64');
  return { ...headers, 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:` };
}

/**
 * The key directory answer, signed as the directory draft asks: over "@authority";req, tagged
 * "http-message-signatures-directory".
 */
export function signDirectory(authority: string) {
  const created = Math.floor(Date.now() / 1000);
  const params = `("@authority";req);created=${created};expires=${created + LIFETIME_S};keyid="${nodeJwk().kid}";alg="ed25519";tag="http-message-signatures-directory"`;
  const base = `"@authority";req: ${authority.toLowerCase()}\n"@signature-params": ${params}`;
  const sig = crypto.sign(null, Buffer.from(base), privateKey()).toString('base64');
  return { 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:` };
}
