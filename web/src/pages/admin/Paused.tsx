/**
 * The pause screen: the hosting payment lapsed past its grace period, so only the owner can reach this Little Dipper.
 * Calm, not alarming: everything is safe, here's how to pick up where you left off, and here's how to take it all
 * with you. Connections and assistants see that it's away; messages to it wait.
 */
import { useState } from 'react';
import { longDate, post } from '../../api';
import { useToast } from '../../ui';
import { useAdmin } from './Layout';
import { PayWindow } from './Settings';

export default function Paused() {
  const { node, refresh } = useAdmin();
  const toast = useToast();
  const [paying, setPaying] = useState(false);
  const b = node.billing;
  if (!b.available || !b.plan) return null;
  const p = b.plan;
  const paid = async (session: string) => {
    setPaying(false);
    if (await post('/api/node/billing/confirm', { session }).catch(() => null)) { toast('Welcome back. Your Little Dipper is awake.'); refresh(); }
  };
  const stripePage = async () => {
    const r = await post<{ url?: string }>(p.card ? '/api/node/billing/portal' : '/api/node/billing/checkout').catch(() => null);
    if (r?.url) window.location.href = r.url;
  };
  return (
    <div style={{ maxWidth: 640, margin: '40px auto', display: 'grid', gap: 18 }}>
      <div className="card" style={{ padding: '30px 32px', gap: 14 }}>
        <div className="card-kicker">Paused</div>
        <div className="card-title" style={{ fontSize: 28 }}>Your Little Dipper is paused</div>
        <div style={{ fontSize: 15 }}>
          {p.lapsedAt ? `Hosting hasn’t been paid since ${longDate(p.lapsedAt)}. ` : ''}Everything you keep here is safe and waiting. {p.card ? 'Update your card' : 'Add a card'} to pick up exactly where you left off: {p.price || '$10 a month'}.
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {p.card
            ? <button className="btn btn-primary" onClick={stripePage}>Update your card</button>
            : <button className="btn btn-primary" onClick={() => (b.payOrigin ? setPaying(true) : stripePage())}>Add a card</button>}
        </div>
        <div className="text-muted" style={{ fontSize: 13 }}>While it’s paused, the people you’re connected with and your assistants see that you’re away. Messages to you wait until you’re back.</div>
      </div>
      <div className="card" style={{ padding: '24px 26px', gap: 10 }}>
        <div className="card-kicker">Yours to keep, either way</div>
        <div style={{ fontSize: 14 }}>You can take everything with you at any time, whether or not you come back.</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <a className="btn btn-secondary" href="/api/export" download>Download everything (JSON)</a>
          <a className="btn btn-secondary" href="/api/export/documents" download>Download your documents (.tar)</a>
        </div>
      </div>
      {paying && <PayWindow onDone={paid} onClose={() => setPaying(false)} onFallback={() => { setPaying(false); stripePage(); }} />}
    </div>
  );
}
