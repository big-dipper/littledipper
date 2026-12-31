import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import { config } from './config.js';
import { isPaused } from './billing.js';
import { HttpError } from './auth.js';
import { canonicalUrl, getNode } from './node.js';
import nodeRoutes from './routes/node.js';
import authRoutes from './routes/auth.js';
import ownerRoutes from './routes/owner.js';
import contactRoutes from './routes/contacts.js';
import peerRoutes from './routes/peer.js';
import emailRoutes from './routes/email.js';
import verificationRoutes from './routes/verification.js';
import miscRoutes from './routes/misc.js';
import mcpRoutes from './routes/mcp.js';
import oauthRoutes from './routes/oauth.js';
import notificationRoutes from './routes/notifications.js';
import aiRoutes from './routes/ai.js';
import importRoutes from './routes/imports.js';
import taskRoutes from './routes/tasks.js';
import domainRoutes from './routes/domains.js';
import messageRoutes from './routes/messages.js';
import documentRoutes from './routes/documents.js';
import bigDipperRoutes from './routes/bigDipper.js';
import copyRoutes from './routes/copies.js';
import calendarRoutes from './routes/calendar.js';
import agentRoutes from './routes/agent.js';
import { demoGuard } from './demo.js';

const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

/** A regular file inside root for this URL path, or null. Rejects anything that escapes root. */
function staticFile(root: string, urlPath: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const file = path.resolve(root, '.' + path.posix.normalize(decoded));
  if (!file.startsWith(root + path.sep) || file.endsWith(path.sep)) return null;
  try { return statSync(file).isFile() ? file : null; } catch { return null; }
}

const API_PREFIXES = ['/api/', '/peer/', '/public/', '/.well-known/'];
/** What the owner can still do while paused: sign in and out, pay, back up, save a recovery kit, export. */
const PAUSED_OWNER_ALLOW = [/^(POST|DELETE) \/api\/auth\//, /^(POST|PUT) \/api\/node\/billing/, /^POST \/api\/node\/backups$/, /^POST \/api\/node\/recovery-kit$/, /^POST \/api\/export/];
const REDIRECT_DAYS = 90;

/** onRoute sees every route as it's registered (the compatibility check lists them; see scripts/compat.ts). */
export async function buildApp(opts: { onRoute?: (method: string, url: string) => void } = {}) {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });

  if (opts.onRoute) {
    const seen = opts.onRoute;
    app.addHook('onRoute', (r) => { for (const m of [r.method].flat()) seen(m, r.url); });
  }
  await app.register(cookie);
  // The hosted demo only: switch off what would spoil it for the next visitor (see demo.ts).
  demoGuard(app);

  // Paused (the hosting payment lapsed past its grace period): only the owner gets in, to pay, save their recovery kit
  // or take their data with them. Connections, assistants, apps and the public page are told it's away.
  app.addHook('onRequest', async (req, reply) => {
    if (!isPaused()) return;
    const p = req.url.split('?')[0];
    if (p.startsWith('/.well-known/') || !API_PREFIXES.some((x) => p.startsWith(x))) return; // the app's pages: the pause screen
    const away = { code: 'paused', message: 'This Little Dipper is paused for now. Its owner can wake it.' };
    // Other nodes, the public page, and anything signed in with a key (assistants, apps) wait outside.
    if (p.startsWith('/peer/') || p.startsWith('/public/') || req.headers.authorization) return reply.code(423).send(away);
    // The owner's browser: reading is fine (their data is theirs); changing things waits, except what helps them.
    if (req.method === 'GET' || req.method === 'HEAD' || PAUSED_OWNER_ALLOW.some((rx) => rx.test(`${req.method} ${p}`))) return;
    return reply.code(423).send({ code: 'paused', message: 'Your Little Dipper is paused. Add a card to pick up where you left off.' });
  });

  // Old custom domains keep answering with redirects to the canonical address for 90 days.
  app.addHook('onRequest', async (req, reply) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (!host) return;
    const n = await getNode().catch(() => null);
    if (!n) return;
    const current = [new URL(n.addresses.host).host, n.addresses.domain].filter(Boolean);
    if (current.includes(host)) return;
    const retired = n.addressHistory.find((h) => h.to && Date.now() - new Date(h.to).getTime() < REDIRECT_DAYS * 86400_000 && h.address.replace(/^https?:\/\//, '') === host);
    if (retired) reply.redirect(canonicalUrl(n) + req.url, req.method === 'GET' || req.method === 'HEAD' ? 301 : 308);
  });

  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ code: err.code, message: err.message, ...err.details });
    const fe = err as FastifyError;
    if (fe.statusCode && fe.statusCode < 500) return reply.code(fe.statusCode).send({ code: fe.code || 'bad_request', message: fe.message });
    req.log.error(err);
    return reply.code(500).send({ code: 'internal', message: 'Something went wrong on this Little Dipper.' });
  });

  await app.register(nodeRoutes);
  await app.register(authRoutes);
  await app.register(ownerRoutes);
  await app.register(contactRoutes);
  await app.register(peerRoutes);
  await app.register(emailRoutes);
  await app.register(verificationRoutes);
  await app.register(miscRoutes);
  await app.register(messageRoutes);
  await app.register(documentRoutes);
  await app.register(bigDipperRoutes);
  await app.register(copyRoutes);
  await app.register(calendarRoutes);
  await app.register(domainRoutes);
  await app.register(mcpRoutes);
  await app.register(oauthRoutes);
  await app.register(notificationRoutes);
  await app.register(taskRoutes);
  await app.register(aiRoutes);
  await app.register(agentRoutes);
  await app.register(importRoutes);

  /**
   * The app's security policy, enforced by the browser: only this node's own code runs here, nothing is loaded from
   * anywhere else, and no other site can show this app in a frame. The single exception, on nodes Big Dipper hosts,
   * is the pay window (a page on its own address, walled off from everything in the app).
   */
  const securityHeaders = () => ({
    'content-security-policy': [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
      "font-src 'self' data:", "connect-src 'self'", `frame-src 'self' blob:${config.payOrigin ? ` ${config.payOrigin}` : ''}`,
      "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
  });

  // The React app: built files from web/dist; every other non-API GET gets index.html.
  const root = config.webDist;
  // Read on each request (it's tiny), so a new web build shows up without restarting the node.
  const indexHtml = () => (existsSync(path.join(root, 'index.html')) ? readFileSync(path.join(root, 'index.html')) : null);
  app.setNotFoundHandler((req, reply) => {
    const urlPath = req.url.split('?')[0];
    const isApi = API_PREFIXES.some((p) => urlPath.startsWith(p));
    if ((req.method === 'GET' || req.method === 'HEAD') && !isApi && config.webDevUrl) return reply.redirect(config.webDevUrl + req.url, 302);
    const html = (req.method === 'GET' || req.method === 'HEAD') && !isApi ? indexHtml() : null;
    if (html) {
      const file = staticFile(root, urlPath);
      if (file) {
        reply.type(MIME[path.extname(file)] || 'application/octet-stream');
        if (urlPath.startsWith('/assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable');
        return reply.send(readFileSync(file));
      }
      return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').headers(securityHeaders()).send(html);
    }
    return reply.code(404).send({ code: 'not_found', message: `No route for ${req.method} ${urlPath}` });
  });

  return app;
}
