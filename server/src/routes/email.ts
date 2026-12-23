/**
 * Email in (see emailIn.ts): Big Dipper delivers an email for this node, signed; the owner sees the address and can
 * clear Gmail's confirmation note.
 */
import type { FastifyInstance } from 'fastify';
import { bad, HttpError, requireSession } from '../auth.js';
import { getNode } from '../node.js';
import { openEnvelope } from '../federation.js';
import { bigDipperDescriptor, hostedByBigDipper } from '../offsite.js';
import { clearGmailConfirm, EMAIL_MAX_BYTES, emailStatus, receiveEmail } from '../emailIn.js';

type Wire = { type: 'email.in'; to: string; rcpt: string; mailFrom: string; raw: string };

export default async function emailRoutes(app: FastifyInstance) {
  /** From Big Dipper only: one email, as it arrived (base64). Answers whether it was taken, so the sender hears why not. */
  app.post('/peer/email', { bodyLimit: Math.ceil(EMAIL_MAX_BYTES * 1.4) + 64 * 1024 }, async (req) => {
    if (!hostedByBigDipper()) throw new HttpError(404, 'not_found', 'No email here');
    const bd = await bigDipperDescriptor();
    const p = openEnvelope<Wire>(req.body, bd.signingKey);
    const n = await getNode();
    if (p.from !== bd.nodeId || p.type !== 'email.in' || p.to !== n._id || typeof p.raw !== 'string') throw new HttpError(403, 'not_allowed', 'Only Big Dipper delivers email here');
    return receiveEmail({ rcpt: String(p.rcpt || ''), mailFrom: String(p.mailFrom || ''), raw: Buffer.from(p.raw, 'base64') });
  });

  /** The node's email address, who may send to it, and Gmail's confirmation if one is waiting. */
  app.get('/api/node/email', async (req) => {
    await requireSession(req);
    return emailStatus(await getNode());
  });

  /** The owner confirmed Gmail forwarding: Home stops showing it. */
  app.post('/api/node/email/confirm-done', async (req) => {
    const p = await requireSession(req);
    if (!p.isSession) throw bad('session_required');
    await clearGmailConfirm();
    return emailStatus(await getNode());
  });
}
