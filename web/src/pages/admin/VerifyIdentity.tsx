/**
 * Verify my identity: a quiet, permanent card on Settings → Identity (owner, Dec 23: optional, whenever they like, no
 * nagging). The plain disclosures come first; the ID photo and selfie happen on Didit's own page, on a phone.
 * For any node connected to Big Dipper (owner, Dec 27): included with hosting, otherwise paid per check on Stripe's
 * own page before it starts.
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { get, longDate, post } from '../../api';
import { Confirm, Dialog, QR, useAsync, useToast, type ConfirmCfg } from '../../ui';

type Fact = { key: string; label: string; value: unknown };
type Status = {
  available: boolean; why?: string; planStarted?: boolean;
  remote?: { state: string; reason: string | null; checkedAt: string | null; canStart: boolean; retryLeft: boolean; renewalDue: string | null; needsPayment?: boolean; plan?: 'included' | 'pay'; price?: string; notEligible?: string | null };
  statement?: { id: string; issuedAt: string; renewalDue: string; checkedBy: string; status: string; renewalOverdue: boolean; facts: Fact[] } | null;
  profileNeeds?: string[];
  match?: { ok: boolean; lines: { key: string; label: string; profile: string | null; onId: string; ok: boolean; fix: string }[] } | null;
};

const monthYear = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
/** A date with no time (a birth date) is the same day everywhere: never shift it by time zone. */
const day = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
const show = (f: Fact) => f.value === true ? 'Yes' : f.value === false ? 'No' : f.key === 'birthDate' ? day(String(f.value)) : String(f.value ?? '—');
const onPhone = () => window.matchMedia('(pointer: coarse)').matches && window.innerWidth < 900;

export function VerifyIdentity() {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const { data: s, setData, reload } = useAsync(() => get<Status>('/api/node/verification'), []);
  const [reading, setReading] = useState(false);
  const [consent, setConsent] = useState(false);
  const [handoff, setHandoff] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  const [busy, setBusy] = useState(false);
  const back = params.get('verify') === 'back';

  // Back from paying on Stripe's page: Big Dipper checks with Stripe, then the check can start.
  useEffect(() => {
    const v = params.get('verify');
    if (v !== 'paid' && v !== 'cancelled') return;
    const session = params.get('session');
    setParams((p) => { p.delete('verify'); p.delete('session'); return p; }, { replace: true });
    if (v === 'cancelled') { toast('Not paid. Nothing has changed.'); return; }
    (async () => {
      const r = await post<Status & { paid: boolean }>('/api/node/verification/confirm', { session }).catch(() => null);
      if (r) setData(r);
      if (r?.paid) { toast('Paid. Now the check itself.'); setReading(true); }
      else toast('We couldn’t confirm the payment yet. Refresh in a minute.');
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const checking = s?.remote?.state === 'checking' || back;
  // While a check is under way, ask every few seconds; the computer updates by itself when the phone finishes.
  useEffect(() => {
    if (!checking && !handoff) return;
    const t = setInterval(async () => {
      const next = await post<Status>('/api/node/verification/refresh').catch(() => null);
      if (!next) return;
      setData(next);
      if (next.remote?.state !== 'checking') {
        setHandoff(null);
        if (back) setParams((p) => { p.delete('verify'); return p; }, { replace: true });
        if (next.statement && next.remote?.state === 'verified') toast('Your identity is verified');
      }
    }, 4000);
    return () => clearInterval(t);
  }, [checking, handoff, back]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!s) return null;
  if (!s.available) {
    return (
      <div className="card" style={{ padding: '24px 26px', gap: 12 }}>
        <div className="card-kicker">Your identity</div>
        <div className="card-title" style={{ fontSize: 20 }}>Verify your identity</div>
        <div style={{ fontSize: 14, maxWidth: 640 }}>
          {s.why === 'not_connected'
            ? <>Big Dipper checks your government ID and a selfie, then signs a statement your Little Dipper keeps. You choose who sees it, one fact at a time. To start, <Link to="/admin/settings/big-dipper">add Big Dipper</Link>.</>
            : 'Identity checks aren’t available on this Little Dipper.'}
        </div>
      </div>
    );
  }
  const r = s.remote!;
  const st = s.statement;
  const pay = r.needsPayment ? (r.price || 'A small fee') : null;

  const start = async () => {
    setBusy(true);
    try {
      // Not hosted: pay first, on Stripe's own page. It sends them back here.
      if (pay) { const { url } = await post<{ url: string }>('/api/node/verification/checkout'); window.location.href = url; return; }
      const same = onPhone();
      const { url } = await post<{ url: string }>('/api/node/verification/start', { sameDevice: same });
      if (same) { window.location.href = url; return; }
      setReading(false);
      setHandoff(url);
      reload();
    } catch (e) {
      toast((e as Error).message || 'That didn’t work. Try again in a minute.');
    } finally { setBusy(false); }
  };

  const card = (children: React.ReactNode) => (
    <div className="card" style={{ padding: '24px 26px', gap: 12 }}>
      <div className="card-kicker">Your identity</div>
      {children}
    </div>
  );

  if (st) {
    return card(<>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span aria-hidden style={{ width: 26, height: 26, borderRadius: '50%', display: 'grid', placeItems: 'center', background: 'var(--color-accent-2)', color: '#fff', fontWeight: 700 }}>✓</span>
        <span className="card-title" style={{ fontSize: 20 }}>{st.renewalOverdue ? `Last verified ${monthYear(st.issuedAt)}, renewal due` : `Verified ${monthYear(st.issuedAt)}`}</span>
      </div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>
        Big Dipper checked your ID and a selfie through {st.checkedBy}, and signed a statement your Little Dipper keeps. Nobody sees any of it unless you choose to show it, one fact at a time.
      </div>
      <div style={{ display: 'grid', gap: 0, maxWidth: 520 }}>
        {st.facts.map((f) => <div key={f.key} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--color-divider)', fontSize: 14 }}><span className="text-muted">{f.label}</span><span>{show(f)}</span></div>)}
      </div>
      <div className="text-muted" style={{ fontSize: 13 }}>
        {st.renewalOverdue ? 'Renew with a new check whenever you like.' : `Renewal due ${longDate(st.renewalDue)}. Nothing is charged automatically.`}
      </div>
      <Match m={s.match ?? null} />
      {s.match?.ok && <div style={{ fontSize: 14 }}><Link to="/admin/public">Show a checkmark on your public profile</Link> <span className="text-muted">· you choose which facts</span></div>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {r.canStart && <button className="btn btn-primary" disabled={busy} onClick={() => setReading(true)}>Renew</button>}
        <button className="btn btn-secondary" onClick={() => setConfirm({
          title: 'Remove your verification?',
          body: 'Big Dipper will show the statement as withdrawn to anyone who checks it, and your Little Dipper forgets it. You can verify again later.',
          cta: 'Remove',
          onConfirm: async () => { setData(await post<Status>('/api/node/verification/remove')); setConfirm(null); toast('Verification removed'); },
        })}>Remove</button>
      </div>
      {reading && <Disclose consent={consent} setConsent={setConsent} busy={busy} onStart={start} onClose={() => setReading(false)} plan={r.plan} pay={pay} price={r.price} />}
      {confirm && <Confirm cfg={confirm} onClose={() => setConfirm(null)} />}
    </>);
  }

  if (!s.planStarted) {
    return card(<>
      <div className="card-title" style={{ fontSize: 20 }}>Verify your identity</div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>{r.notEligible === 'plan_not_started' || !r.notEligible ? 'You can verify your identity once your plan starts. It’s optional, and it’s included with hosting.' : 'Identity checks aren’t open at Big Dipper just now. Try again later.'}</div>
    </>);
  }

  const headline = checking ? 'Checking…'
    : r.state === 'declined' ? 'Your check didn’t go through'
    : r.state === 'duplicate' ? 'This ID is verified elsewhere'
    : r.state === 'failed' ? 'We couldn’t finish your check'
    : 'Verify your identity';
  const body = checking ? 'Finish on your phone. This page updates by itself. You can also leave and come back: the result waits here.'
    : r.state === 'none' || r.state === 'abandoned' ? 'Optional. Once you’re verified, you can show a business that you’re a real person, or over 21, without showing anything else.'
    : r.reason || '';

  return card(<>
    <div className="card-title" style={{ fontSize: 20 }}>{headline}</div>
    <div style={{ fontSize: 14, maxWidth: 640 }}>{body}</div>
    {r.state === 'declined' && r.retryLeft && !pay && <div style={{ fontSize: 14, maxWidth: 640 }}>You can try once more for free. Good light and the whole ID in the photo help.</div>}
    {checking && !handoff && <button className="btn btn-secondary" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={start}>{onPhone() ? 'Continue the check' : 'Show the code again'}</button>}
    {!checking && r.canStart && !!s.profileNeeds?.length && (
      <div style={{ fontSize: 14, maxWidth: 640, padding: '10px 12px', borderRadius: 12, background: 'var(--color-accent-100)' }}>
        First add your {s.profileNeeds.join(' and ')} to your profile, exactly as your ID shows them. The check matches your ID against your profile. <Link to={s.profileNeeds.includes('legal name') ? '/admin/life/names' : '/admin/life/birth'}>Add it</Link>
      </div>
    )}
    {!checking && r.canStart && !s.profileNeeds?.length && (
      <button className="btn btn-primary" style={{ alignSelf: 'flex-start' }} onClick={() => setReading(true)}>{r.state === 'none' || r.state === 'abandoned' || pay ? 'Verify my identity' : 'Try again'}{pay ? ` · ${pay}` : ''}</button>
    )}
    {reading && <Disclose consent={consent} setConsent={setConsent} busy={busy} onStart={start} onClose={() => setReading(false)} plan={r.plan} pay={pay} price={r.price} />}
    {handoff && (
      <Dialog title="Continue on your phone" onClose={() => setHandoff(null)} width={460}>
        <div style={{ display: 'grid', gap: 14, justifyItems: 'center', textAlign: 'center' }}>
          <QR text={handoff} size={190} alt="QR code to continue the identity check on your phone" />
          <div style={{ fontSize: 14 }}>Point your phone’s camera at the code. You’ll photograph your ID and take a selfie on Didit’s page, then this screen updates by itself.</div>
          <a href={handoff} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13 }}>Or continue on this computer, with its camera</a>
        </div>
      </Dialog>
    )}
  </>);
}

/**
 * The checkmark says "this profile matches a government ID", so it only shows while it does. A line that doesn't
 * match says what each side says and where to change it.
 */
function Match({ m }: { m: Status['match'] }) {
  if (!m) return null;
  if (m.ok) return <div style={{ fontSize: 14 }}><span style={{ color: 'var(--color-accent-2)', fontWeight: 600 }}>✓ Your profile matches your ID.</span> <span className="text-muted">If you change your name or birth date, the checkmark comes off until they match again.</span></div>;
  const val = (l: NonNullable<Status['match']>['lines'][number], v: string | null) => !v ? 'nothing yet' : l.key === 'birthDate' ? day(v) : v;
  return (
    <div style={{ display: 'grid', gap: 8, padding: '12px 14px', borderRadius: 12, background: 'var(--color-accent-100)', fontSize: 14, maxWidth: 640 }}>
      <div style={{ fontWeight: 600 }}>Your profile doesn’t match your ID, so no checkmark shows.</div>
      {m.lines.filter((l) => !l.ok).map((l) => (
        <div key={l.key}>{l.label}: your ID says <b>{val(l, l.onId)}</b>, your profile says <b>{val(l, l.profile)}</b>. <Link to={l.fix}>Change it</Link></div>
      ))}
      <div className="text-muted" style={{ fontSize: 13 }}>Capitals, accents and a missing middle name don’t count. Nicknames do.</div>
    </div>
  );
}

const ICONS: Record<string, React.ReactNode> = {
  id: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="9" cy="11" r="2.2" /><path d="M5.8 16.2c.6-1.6 1.8-2.4 3.2-2.4s2.6.8 3.2 2.4M14.5 10h4M14.5 13.5h3" /></>,
  kept: <><path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z" /><path d="M8.8 12.2l2.2 2.2 4.2-4.4" /></>,
  seen: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.8" /></>,
};
const Icon = ({ name }: { name: string }) => (
  <span aria-hidden style={{ flex: '0 0 auto', width: 38, height: 38, borderRadius: 12, display: 'grid', placeItems: 'center', background: 'var(--color-accent-2-100)', color: 'var(--color-accent-2)' }}>
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{ICONS[name]}</svg>
  </span>
);

/**
 * Everything they should know before anything is collected: three short points up front, the full detail one tap
 * away, and the consent and price right by the button. Fits a laptop screen without scrolling.
 */
function Disclose({ consent, setConsent, busy, onStart, onClose, plan, pay, price }: { consent: boolean; setConsent: (v: boolean) => void; busy: boolean; onStart: () => void; onClose: () => void; plan?: 'included' | 'pay'; pay: string | null; price?: string }) {
  const [more, setMore] = useState(false);
  const point = (icon: string, h: string, t: string) => (
    <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
      <Icon name={icon} />
      <div><div style={{ fontWeight: 600, fontSize: 15 }}>{h}</div><div className="text-muted" style={{ fontSize: 14, lineHeight: 1.45 }}>{t}</div></div>
    </div>
  );
  const detail = (h: string, t: string) => <div><span style={{ fontWeight: 600 }}>{h}.</span> {t}</div>;
  const cost = plan === 'pay' ? (pay ? `${pay}, once` : `Paid${price ? ` (${price})` : ''}`) : 'Included with hosting';
  return (
    <Dialog title="Verify your identity" onClose={onClose} width={520} actions={<>
      <button className="btn btn-secondary" onClick={onClose}>Not now</button>
      <button className="btn btn-primary" disabled={!consent || busy} onClick={onStart}>{busy ? (pay ? 'Opening Stripe…' : 'Starting…') : pay ? `Pay ${pay} and continue` : 'Continue'}</button>
    </>}>
      <div style={{ display: 'grid', gap: 18 }}>
        <div style={{ fontSize: 15, lineHeight: 1.5 }}>About two minutes on your phone. Big Dipper signs a statement that you’re a real person, and you can show a checkmark on your profile that anyone can check.</div>
        {point('id', 'Your ID and a selfie', 'Your ID must show the same legal name and birth date as your profile. If they don’t match, nothing is signed.')}
        {point('kept', 'Photos deleted right away', 'They go only to Didit, our ID checking company, and are deleted once the result is in. Your Little Dipper keeps the signed statement.')}
        {point('seen', 'You choose who sees it', 'One fact at a time. Show “over 21” without your name.')}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '12px 16px', borderRadius: 14, background: 'var(--color-accent-100)', fontSize: 14 }}>
          <span><b>{cost}</b> <span className="text-muted">· one free retry</span></span>
          <button className="btn btn-ghost" style={{ fontSize: 13, padding: '4px 10px' }} onClick={() => setMore(!more)} aria-expanded={more}>{more ? 'Hide details' : 'All the details'}</button>
        </div>

        {more && (
          <div style={{ display: 'grid', gap: 10, fontSize: 13, lineHeight: 1.5, padding: '2px 2px 0' }}>
            {detail('What’s checked', 'Your government ID, and a selfie to show it’s really you holding it. A missing middle name is fine; a nickname isn’t.')}
            {detail('Who checks it', 'Didit, on its own page. The photos never pass through your Little Dipper or Big Dipper.')}
            {detail('What Didit keeps', 'Nothing, once the result is in. We delete the check at Didit right away: the photos, the selfie, the face scan and what was read from your ID.')}
            {detail('What Big Dipper keeps', 'Your profile’s legal name and date of birth only until the result is in. After that, the statement’s dates and whether it still stands, and a scrambled code made from your ID number so one ID verifies one Little Dipper. No name, no birth date, no photos.')}
            {detail('What your Little Dipper keeps', 'The signed statement: a real person, your legal name, date of birth, over 18 and over 21, and the country of your ID.')}
            {detail('Price', plan === 'pay' ? `${pay ? `${pay}, once, paid on Stripe’s secure page before the check starts` : 'Paid'}. It includes one free retry if the check doesn’t go through.` : 'Included with hosting, with one free retry if a check doesn’t go through.')}
            {detail('Changing your mind', 'Stop partway whenever you like, and remove your verification later on this tab.')}
          </div>
        )}

        <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 14, cursor: 'pointer' }}>
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} style={{ marginTop: 3 }} />
          <span>I agree to Didit scanning my face to match it to my ID photo, for this check only.</span>
        </label>
        <div className="text-muted" style={{ fontSize: 12.5 }}>{pay ? 'Next: pay on Stripe’s page, come back here, then photograph your ID on Didit’s page.' : 'Next: Didit’s page, to photograph your ID. Then you come right back.'}</div>
      </div>
    </Dialog>
  );
}
