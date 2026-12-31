import type { FastifyInstance } from 'fastify';
import { ctx } from '../ctx.js';
import { audit, ownerActor } from '../audit.js';
import { bad, bearer, checkKeyScopes, COOKIE, findKey, HttpError, issueKey, notFound, rateLimit, requireOwner, requireSession, SCOPES, type ApiKeyDoc, type AssistantMode } from '../auth.js';

const MODE_TEXT: Record<AssistantMode, string> = { answer: 'answer questions only', suggest: 'suggest changes', make: 'make changes' };
import { ownerName, profileLines, PROFILE_LINES, publicName } from '../profile.js';
import { getDomain } from '../domains/records.js';
import { canonicalUrl, getNode } from '../node.js';
import { connectPolicy, sendSigned, tokenHash, type PartyDoc, type InviteDoc, type LinkDoc, type PublicProfileDoc } from '../federation.js';
import { contactsSharing, endLink, nudgePeers } from '../contacts.js';
import { listDomains, recordOut, versionRecord } from '../domains/records.js';
import { appVersions, sessionsOf, undoChanges } from '../undo.js';
import { getOwner } from '../owner.js';
import { checkSections, identityShown, publicFields, publicView, sectionsOf } from '../publicProfile.js';
import { sign } from '../crypto.js';
import type { AuditDoc } from '../audit.js';

async function profileDoc() {
  const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
  if (!pp) throw notFound('not_claimed');
  return { ...pp, connectRequests: connectPolicy(pp) };
}

export default async function miscRoutes(app: FastifyInstance) {
  // ── public profile ───────────────────────────────────────────────────
  app.get('/public/profile', async (req) => {
    const n = await getNode();
    if (!n.claimed) throw notFound('not_claimed');
    const pp = await profileDoc();
    // Count visitors, not the owner looking at their own page.
    if (!(await findKey(req.cookies[COOKIE.session], ['session']))) {
      const day = new Date().toISOString().slice(0, 10);
      await ctx.store.update('nodes', n._id, { publicViews: { day, count: n.publicViews?.day === day ? n.publicViews.count + 1 : 1 } });
    }
    // `fields` stays for older clients; `sections` is the profile as laid out.
    return {
      ...(await publicView(pp)), fields: await publicFields(pp),
      connectButton: !!pp.connectButton && pp.connectRequests === 'anyone', madeWith: pp.madeWith !== false, address: canonicalUrl(n), ownerFirstName: ((await publicName(pp)) || (await ownerName())).split(' ')[0],
    };
  });

  /**
   * The proof behind the profile's "Verified by Big Dipper": Big Dipper's signed statement, and the values of only the
   * facts the owner chose to show. Anyone can check it without asking Big Dipper or this node to vouch: the statement
   * is signed by Big Dipper, each fact is checked against its digest, and with ?challenge= this node also signs the
   * challenge with its own key, so a copy of the statement on someone else's page doesn't pass. Whether it still
   * stands is Big Dipper's /verify/status.
   */
  app.get('/public/identity', async (req, reply) => {
    reply.header('access-control-allow-origin', '*').header('cache-control', 'no-store');
    rateLimit(req, 'public-identity', 60, 60_000);
    const n = await getNode();
    if (!n.claimed) throw notFound('not_claimed');
    const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
    const sec = pp && sectionsOf(pp).find((s) => s.type === 'identity');
    const x = sec && sec.type === 'identity' ? await identityShown(sec) : null;
    if (!x) throw new HttpError(404, 'not_shown', 'This Little Dipper doesn’t show a verified identity.');
    const challenge = String((req.query as { challenge?: string }).challenge ?? '');
    if (challenge && !/^[A-Za-z0-9_-]{16,128}$/.test(challenge)) throw bad('invalid_value', 'challenge: 16 to 128 letters, digits, - or _');
    const address = canonicalUrl(n);
    // The name the profile shows goes into the signed proof, so a checker compares the name this node vouches for.
    const name = (await publicName(pp ?? null)) || null;
    const proof = challenge ? { type: 'littledipper.identity-proof', challenge, address, nodeId: n._id, statementId: x.statement.id, name, at: new Date().toISOString() } : null;
    return {
      address, nodeId: n._id, statement: x.statement, signature: x.signature, disclosures: x.disclosures,
      ...(proof ? { proof, proofSignature: sign(ctx.keys.signing.privateKey, proof) } : {}),
    };
  });

  app.get('/public/invites/:token', async (req, reply) => {
    // Open to any site: Big Dipper's Get Started shows who invited you while you set up.
    reply.header('access-control-allow-origin', '*');
    const { token } = req.params as { token: string };
    const [id, secret] = token.split('.');
    const inv = await ctx.store.get<InviteDoc>('invites', id || '');
    const n = await getNode();
    const pp = await ctx.store.get<PublicProfileDoc>('publicProfile', 'public');
    const valid = !!inv && inv.tokenHash === tokenHash(secret || '') && !inv.usedByNodeId && new Date(inv.expiresAt).getTime() > Date.now();
    return { valid, displayName: (await publicName(pp ?? null)) || null, address: canonicalUrl(n), expiresAt: valid ? inv!.expiresAt : null };
  });

  app.get('/api/public-profile', async (req) => {
    await requireOwner(req, 'owner:read');
    const pp = await profileDoc();
    return { ...pp, sections: sectionsOf(pp), fields: await publicFields(pp), view: await publicView(pp) };
  });

  app.put('/api/public-profile', async (req) => {
    const p = await requireOwner(req, 'public:write');
    const pp = await profileDoc();
    const b = (req.body || {}) as Partial<Pick<PublicProfileDoc, 'nameId' | 'headline' | 'fieldKeys' | 'connectRequests' | 'connectButton' | 'madeWith' | 'sections'>>;
    const patch: Partial<PublicProfileDoc> = {};
    // The public name points to one of your Names entries (a professional or pen name is fine: it's a name you use).
    if (b.nameId !== undefined) {
      if (b.nameId !== null) {
        const r = await ctx.store.get<{ _id: string; domain: string }>('records', String(b.nameId));
        if (!r || r.domain !== 'names' || !(await getDomain('names'))) throw bad('invalid_value', 'The public name must be one of your Names entries');
      }
      patch.nameId = b.nameId;
    }
    if (b.headline !== undefined) patch.headline = String(b.headline).slice(0, 280);
    if (b.fieldKeys) {
      const lines = await profileLines();
      for (const k of b.fieldKeys) {
        const label = PROFILE_LINES.find(([x]) => x === k)?.[1];
        if (!label) throw bad('unknown_field', `Your profile has no ${k}`);
        if (lines.find((l) => l.key === k)?.sensitivity === 'secret') throw bad('secret_never_public', `${label} is secret and can never be public`);
      }
      patch.fieldKeys = [...new Set(b.fieldKeys)];
    }
    if (b.sections !== undefined) patch.sections = await checkSections(b.sections);
    if (b.connectRequests !== undefined) {
      if (!['off', 'anyone'].includes(b.connectRequests)) throw bad('bad_connect_requests');
      patch.connectRequests = b.connectRequests;
    }
    if (b.connectButton !== undefined) patch.connectButton = b.connectButton === true;
    if (b.madeWith !== undefined) patch.madeWith = b.madeWith === true;
    await ctx.store.update('publicProfile', 'public', patch);
    const what = [
      patch.fieldKeys && 'visible fields', patch.sections && 'sections', patch.connectRequests && 'who can ask to connect', patch.connectButton !== undefined && 'Connect button', patch.madeWith !== undefined && '“Made with Little Dipper” line', (patch.nameId !== undefined || patch.headline !== undefined) && 'header',
    ].filter(Boolean).join(', ');
    await audit({ actor: ownerActor(p.key._id), action: 'public.update', resource: 'publicProfile', text: `You changed your public profile (${what})`, tone: 'owner' });
    const out = await profileDoc();
    return { ...out, sections: sectionsOf(out), fields: await publicFields(out), view: await publicView(out) };
  });

  // ── keys ─────────────────────────────────────────────────────────────
  app.get('/api/keys', async (req) => {
    const p = await requireOwner(req, 'keys:manage');
    const all = await ctx.store.find<ApiKeyDoc>('apiKeys', { kind: { $in: ['session', 'app', 'peer'] } }, { sort: { createdAt: 1 } });
    const live = all.filter((k) => !k.revokedAt && (!k.expiresAt || new Date(k.expiresAt).getTime() > Date.now()));
    return {
      items: live.map((k) => ({
        id: k._id, name: k.kind === 'session' && k._id === p.key._id ? 'This browser' : k.name, kind: k.kind, prefix: k.prefix,
        scopes: k.scopes, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, current: k._id === p.key._id, contactId: k.contactId || null, assistant: k.assistant ?? null,
      })),
      scopes: SCOPES,
      domainScopes: (await listDomains()).map((d) => ({ domain: d.id, label: d.label, read: `${d.id}:read`, write: `${d.id}:write` })),
    };
  });

  /** Who am I: any key can read its own name, scopes and expiry (an assistant checks what it may do). */
  app.get('/api/keys/me', async (req) => {
    const k = (await findKey(req.cookies[COOKIE.session], ['session'])) ?? (await findKey(bearer(req), ['session', 'app']));
    if (!k) throw new HttpError(401, 'unauthenticated', 'Sign in required');
    // An assistant also learns its agent permissions here: what it may do for the owner, and what always asks first.
    const agent = k.kind === 'app' && k.contactId ? await (await import('../agent/whoami.js')).agentRules(k.contactId) : null;
    return { id: k._id, name: k.name, kind: k.kind, scopes: k.scopes, assistant: k.assistant ?? null, ...(agent ? { agent } : {}), createdAt: k.createdAt, expiresAt: k.expiresAt, lastUsedAt: k.lastUsedAt };
  });

  /**
   * A new key. Two kinds: a developer's raw key (scopes chosen by hand, never an owner-only power), or a key for a
   * party, such as an assistant that can't connect through the consent page. A party's key carries nothing itself:
   * what it can see and change comes from that party's share, so the owner manages it on the party's page.
   */
  app.post('/api/keys', async (req, reply) => {
    const p = await requireSession(req);
    const b = (req.body || {}) as { name?: string; scopes?: string[]; party?: string };
    if (b.party) {
      const party = await ctx.store.get<PartyDoc>('parties', String(b.party));
      if (!party) throw notFound('party_not_found');
      if (party.node) throw bad('has_node', `${party.name} has a Little Dipper: you're connected node to node, no key needed.`);
      const old = await ctx.store.find<ApiKeyDoc>('apiKeys', { kind: 'app', contactId: party._id });
      for (const k of old) if (!k.revokedAt) await ctx.store.update('apiKeys', k._id, { revokedAt: new Date().toISOString() }); // one key per relationship
      const { secret, doc } = await issueKey({ kind: 'app', name: party.name, scopes: [], contactId: party._id });
      await audit({ actor: ownerActor(p.key._id), action: 'key.create', resource: `apiKeys/${doc._id}`, text: `You made a key for ${party.name}. It sees and changes what you share with them.`, tone: 'owner' });
      reply.code(201);
      return { id: doc._id, name: party.name, party: party._id, prefix: doc.prefix, secret };
    }
    // Fixed scopes plus {domain}:read / {domain}:write for every domain in the catalog.
    const domainScopes = (await listDomains()).flatMap((d) => [`${d.id}:read`, `${d.id}:write`]);
    const valid = new Set<string>([...SCOPES, ...domainScopes]);
    const unknown = (b.scopes || []).filter((s) => !valid.has(s));
    if (unknown.length) throw bad('unknown_scope', `Unknown scope: ${unknown.join(', ')}`);
    const scopes = [...new Set(b.scopes || [])];
    if (!scopes.length) throw bad('scopes_required', 'Pick at least one scope');
    await checkKeyScopes(scopes);
    const name = String(b.name || '').trim() || 'New key';
    const { secret, doc } = await issueKey({ kind: 'app', name, scopes });
    await audit({ actor: ownerActor(p.key._id), action: 'key.create', resource: `apiKeys/${doc._id}`, text: `You created the API key “${name}”`, tone: 'owner' });
    reply.code(201);
    return { id: doc._id, name, scopes, prefix: doc.prefix, secret };
  });

  app.delete('/api/keys/:id', async (req) => {
    const p = await requireOwner(req, 'keys:manage');
    const { id } = req.params as { id: string };
    const k = await ctx.store.get<ApiKeyDoc>('apiKeys', id);
    if (!k || k.revokedAt) throw notFound('key_not_found');
    if (k._id === p.key._id) throw bad('current_session', 'Sign out instead');
    if (k.kind === 'peer' && k.contactId) {
      // Revoking a peer token ends the connection; the contact stays in the list.
      const c = await ctx.store.get<PartyDoc>('parties', k.contactId);
      const link = c?.node ? await ctx.store.get<LinkDoc>('nodeLinks', c.node.linkId) : null;
      if (link && link.status !== 'revoked') {
        try { await sendSigned(link.peerUrl, '/peer/links/revoke', { type: 'link.revoke' }); } catch { /* best effort */ }
        await endLink(link, 'Disconnected');
      }
    }
    await ctx.store.update('apiKeys', k._id, { revokedAt: new Date().toISOString() });
    await audit({ actor: ownerActor(p.key._id), action: 'key.revoke', resource: `apiKeys/${k._id}`, text: `You revoked ${k.kind === 'peer' ? `${k.name}'s access` : `the key “${k.name}”`}`, tone: 'owner' });
    return { revoked: true };
  });

  // ── an assistant's sessions, and undoing them ─────────────────────────
  const appKeyOr404 = async (id: string) => {
    const k = await ctx.store.get<ApiKeyDoc>('apiKeys', id);
    if (!k || k.kind !== 'app') throw notFound('key_not_found');
    return k;
  };

  /** What an app or assistant changed, grouped into sessions (no gap over 30 minutes), newest first. Works after it's revoked. */
  app.get('/api/keys/:id/sessions', async (req) => {
    await requireSession(req);
    const k = await appKeyOr404((req.params as { id: string }).id);
    const domains = new Map((await listDomains()).map((d) => [d.id, d]));
    const sessions = sessionsOf(await appVersions(k._id)).slice(0, 30);
    return {
      key: { id: k._id, name: k.name, revoked: !!k.revokedAt },
      items: sessions.map((s) => {
        const records = new Map<string, { recordId: string; domain: string; domainLabel: string; title: string; added: boolean; changes: number }>();
        for (const v of s) {
          const d = domains.get(v.domain);
          const r = records.get(v.recordId) ?? { recordId: v.recordId, domain: v.domain, domainLabel: d?.label ?? v.domain, title: '', added: false, changes: 0 };
          r.title = d ? recordOut(d, versionRecord(v)).title : v.recordId;
          r.added ||= v.action === 'create';
          r.changes++;
          records.set(v.recordId, r);
        }
        return { start: s[0].at, end: s.at(-1)!.at, changes: s.length, records: [...records.values()] };
      }),
    };
  });

  /** Undo one session, field by field. Fields changed since by someone else are left alone and reported. */
  app.post('/api/keys/:id/sessions/undo', async (req) => {
    const p = await requireSession(req);
    const k = await appKeyOr404((req.params as { id: string }).id);
    const start = String((req.body as { start?: string } | null)?.start || '');
    const session = sessionsOf(await appVersions(k._id)).find((s) => s[0].at === start);
    if (!session) throw notFound('session_not_found');
    const results = await undoChanges(session, k._id, { type: 'owner', id: p.key._id });
    for (const dom of new Set(results.filter((r) => r.outcome === 'reverted' || r.outcome === 'removed').map((r) => r.domain))) nudgePeers(await contactsSharing(dom));
    const n = results.filter((r) => r.outcome === 'reverted' || r.outcome === 'removed').length;
    await audit({ actor: ownerActor(p.key._id), action: 'undo.session', resource: `apiKeys/${k._id}`, text: `You undid ${k.name}'s changes to ${n} ${n === 1 ? 'entry' : 'entries'}`, tone: 'owner' });
    return { results };
  });

  // ── audit ────────────────────────────────────────────────────────────
  app.get('/api/audit', async (req) => {
    await requireOwner(req, 'audit:read');
    const q = req.query as { limit?: string; before?: string; action?: string };
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
    let items = await ctx.store.find<AuditDoc>('audit', q.action ? { action: q.action } : {}, { sort: { at: -1 } });
    if (q.before) items = items.filter((e) => e.at < q.before!);
    return { items: items.slice(0, limit) };
  });

}
