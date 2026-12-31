/**
 * The owner's OK for something an assistant wants to do for them (agent permissions): what it will do, where, why
 * it's asking, and what the other side will learn. Answered with a passkey, even when already signed in. Opened
 * from the assistant's chat, from "Needs you", or from the link the assistant shows.
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { startAuthentication } from '@simplewebauthn/browser';
import { get, post } from '../api';

type Ok = {
  id: string; assistant: string; partyId: string; kind: 'request' | 'link'; purposeLabel: string; host: string | null; summary: string;
  exception: string; exceptionLabel: string; reason: string; canAdd: boolean; status: 'pending' | 'approved' | 'declined' | 'expired' | 'used';
  choice: 'once' | 'add' | null; detail: { method?: string; url?: string; recipient?: string }; sees: string; expiresAt: string;
};

const short = (name: string) => name.replace(/ \(in Little Dipper\)$/, '');

export default function AgentOk() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [o, setO] = useState<Ok | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get<Ok>(`/api/agent/oks/${encodeURIComponent(id)}`).then(setO).catch((e: Error & { status?: number }) => {
      if (e.status === 401 || /sign in/i.test(e.message)) nav(`/login?next=${encodeURIComponent(`/ok/${id}`)}`, { replace: true });
      else setError(e.message);
    });
  }, [id, nav]);

  const answer = async (choice: 'once' | 'add' | 'decline') => {
    setBusy(true); setError('');
    try {
      if (choice === 'decline') { setO(await post<Ok>(`/api/agent/oks/${id}/decide`, { choice })); return; }
      const { challengeId, options } = await post(`/api/agent/oks/${id}/options`, {});
      const response = await startAuthentication({ optionsJSON: options });
      setO(await post<Ok>(`/api/agent/oks/${id}/decide`, { choice, challengeId, response }));
    } catch (e) {
      if ((e as Error).name !== 'NotAllowedError') setError((e as Error).message);
    } finally { setBusy(false); }
  };

  const who = o ? short(o.assistant) : '';
  const where = o ? (o.host ?? o.detail.recipient ?? '') : '';

  return (
    <main style={{ minHeight: '100dvh', padding: '28px 18px 32px', background: 'var(--color-bg)', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: 440, margin: '0 auto', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 }}>
        <div className="text-muted" style={{ fontSize: 13 }}>Little Dipper · {location.host}</div>
        {!o && !error && <p className="text-muted">Loading…</p>}
        {error && !o && <p style={{ color: 'var(--color-accent-700)' }}>{error}</p>}
        {o && (
          <>
            <div style={{ display: 'grid', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--color-accent-700)' }}>{who} is asking</div>
              <h1 style={{ margin: 0, fontSize: 27, lineHeight: 1.15, overflowWrap: 'anywhere' }}>{o.summary}</h1>
            </div>
            <div className="card" style={{ padding: '6px 16px', gap: 0 }}>
              {[
                ['It will', `${o.kind === 'link' ? 'Vouch for a message' : o.detail.method === 'POST' ? 'Send a request' : 'Look something up'}${where ? (o.kind === 'link' ? ` to ${where}` : ` on ${where}`) : ''}`],
                ['For', o.purposeLabel],
                ['Why it’s asking you', o.reason],
                [o.kind === 'link' ? 'They will see' : `${where || 'The site'} will see`, `${o.sees}. Sent by ${who}, vouched for by your Little Dipper.`],
              ].map(([k, v], i) => (
                <div key={k} style={{ padding: '11px 0', borderTop: i ? '1px solid var(--color-divider)' : 'none', display: 'grid', gap: 2 }}>
                  <div className="text-muted" style={{ fontSize: 13, fontWeight: 600 }}>{k}</div>
                  <div style={{ fontSize: 15, lineHeight: 1.45, overflowWrap: 'anywhere' }}>{v}</div>
                </div>
              ))}
            </div>
            {o.detail.url && <div className="text-muted mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{o.detail.method} {o.detail.url}</div>}

            {o.status === 'pending' ? (
              <div style={{ display: 'grid', gap: 10, marginTop: 4 }}>
                <button className="btn btn-primary" disabled={busy} onClick={() => answer('once')} style={{ padding: 15, fontSize: 16 }}>Allow once, with your passkey</button>
                {o.canAdd && <button className="btn btn-secondary" disabled={busy} onClick={() => answer('add')} style={{ padding: 14, fontSize: 15 }}>Add “{o.purposeLabel}” to {who}’s permissions</button>}
                <button className="btn btn-ghost" disabled={busy} onClick={() => answer('decline')}>Not now</button>
                {!o.canAdd && <div className="text-muted" style={{ fontSize: 13, lineHeight: 1.45 }}>{o.exceptionLabel} always asks you first, so this can only be allowed once.</div>}
                {error && <div style={{ color: 'var(--color-accent-700)', fontSize: 14 }}>{error}</div>}
              </div>
            ) : (
              <div className="card" style={{ padding: '14px 16px', gap: 6 }}>
                <div style={{ fontWeight: 600 }}>
                  {o.status === 'approved' ? (o.choice === 'add' ? `Added. ${who} can go ahead.` : `OK’d once. ${who} can go ahead.`)
                    : o.status === 'used' ? `Done. ${who} went ahead.` : o.status === 'declined' ? `You said no. ${who} won’t do it.` : 'This ask expired. Your assistant can ask again.'}
                </div>
                {o.status === 'approved' && <div className="text-muted" style={{ fontSize: 13.5 }}>Go back to your chat and tell {who} it’s OK’d.</div>}
              </div>
            )}
            <Link to={`/admin/relationships/${o.partyId}`} className="text-muted" style={{ fontSize: 13 }}>{who}’s permissions</Link>
          </>
        )}
      </div>
    </main>
  );
}
