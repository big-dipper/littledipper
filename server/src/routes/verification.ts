/**
 * Verify my identity (see verification.ts). Only the owner, signed in: assistants and other keys can't start,
 * read or remove it.
 */
import type { FastifyInstance } from 'fastify';
import { bad, requireSession } from '../auth.js';
import { confirmVerificationPayment, refreshVerification, removeVerification, startVerification, verificationCheckout, verificationStatus } from '../verification.js';

export default async function verificationRoutes(app: FastifyInstance) {
  const owner = async (req: Parameters<typeof requireSession>[0]) => {
    const p = await requireSession(req);
    if (!p.isSession) throw bad('session_required');
    return p;
  };

  /** Where verification stands, and the verified facts (the owner's own). */
  app.get('/api/node/verification', async (req) => {
    await owner(req);
    return verificationStatus();
  });

  /** Start a check: answers with the checking service's own page, to open on a phone. */
  app.post('/api/node/verification/start', async (req) => {
    await owner(req);
    return startVerification((req.body as { sameDevice?: boolean } | null)?.sameDevice === true);
  });

  /** Nodes Big Dipper doesn't host: a link to Stripe's page to pay for one check. */
  app.post('/api/node/verification/checkout', async (req) => {
    await owner(req);
    return verificationCheckout();
  });

  /** Back from paying: { session }. Big Dipper asks Stripe whether it's paid; answers with the new status. */
  app.post('/api/node/verification/confirm', async (req) => {
    await owner(req);
    const paid = await confirmVerificationPayment(String((req.body as { session?: string } | null)?.session ?? ''));
    return { paid, ...(await verificationStatus()) };
  });

  /** Ask Big Dipper again now (the page does this while a check is under way). */
  app.post('/api/node/verification/refresh', async (req) => {
    await owner(req);
    await refreshVerification();
    return verificationStatus();
  });

  /** Remove the verification: withdrawn at Big Dipper, forgotten here. */
  app.post('/api/node/verification/remove', async (req) => {
    const p = await owner(req);
    await removeVerification(p.key._id);
    return verificationStatus();
  });
}
