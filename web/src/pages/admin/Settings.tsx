import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { startRegistration } from '@simplewebauthn/browser';
import { addr, bytes, copy, del, get, longDate, patch, post, put, saveFile, whenLabel } from '../../api';
import { Confirm, Dialog, Loading, Pills, QR, Toggle, useAction, useAsync, useToast, type ConfirmCfg, count } from '../../ui';
import { useAdmin } from './Layout';
import { ForwardFrom } from './ForwardFrom';
import { VerifyIdentity } from './VerifyIdentity';
import BigDipperSetup from './BigDipperSetup';
import Apps from './Apps';
import { AppearanceControls } from './Appearance';
import { downloadBackup, useDeviceBackup } from '../../deviceBackup';

type Tab = 'address' | 'identity' | 'hosting' | 'backups' | 'security' | 'appearance' | 'apps' | 'big-dipper';
const TABS: [Tab, string][] = [['address', 'Address'], ['identity', 'Identity'], ['hosting', 'Hosting'], ['backups', 'Backups'], ['security', 'Security'], ['appearance', 'Appearance'], ['apps', 'Apps and access'], ['big-dipper', 'Big Dipper']];

const Step = ({ n, children }: { n: number; children: React.ReactNode }) => (
  <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', fontSize: 14 }}>
    <span style={{ width: 24, height: 24, borderRadius: '50%', background: 'var(--color-accent-200)', color: 'var(--color-accent-800)', display: 'grid', placeItems: 'center', fontSize: 12, flex: 'none' }}>{n}</span>
    <span>{children}</span>
  </div>
);

export default function Settings() {
  const { tab: tabParam } = useParams();
  const nav = useNavigate();
  const { tech, setTech } = useAdmin();
  const tab: Tab = TABS.some(([k]) => k === tabParam) ? (tabParam as Tab) : 'address';
  return (
    <div data-screen-label="Node settings" style={{ maxWidth: 960 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <h1>Settings</h1>
        <Link to="/admin/activity" className="btn btn-secondary">Activity log</Link>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 6 }}>
        <Toggle on={tech} label="Show technical details" onChange={() => setTech(!tech)} />
        <div><div style={{ fontSize: 14, fontWeight: 600 }}>Show technical details</div><div className="text-muted" style={{ fontSize: 12 }}>Keys, endpoints, DNS records and the build reference pages.</div></div>
      </div>
      <Pills value={tab} options={TABS} onChange={(k) => nav(`/admin/settings/${k}`)} style={{ margin: '16px 0 24px' }} size={13} />
      {tab === 'address' && <AddressTab />}
      {tab === 'identity' && <div style={{ display: 'grid', gap: 18 }}><VerifyIdentity /></div>}
      {tab === 'hosting' && <HostingTab />}
      {tab === 'backups' && <BackupsTab />}
      {tab === 'security' && <SecurityTab />}
      {tab === 'appearance' && <div className="card" style={{ padding: '20px 22px', maxWidth: 640 }}><AppearanceControls /></div>}
      {tab === 'apps' && <Apps embedded />}
      {tab === 'big-dipper' && <BigDipperSetup />}
    </div>
  );
}

const ASK: ['anyone' | 'off', string, string][] = [
  ['anyone', 'Anyone with my address', 'Someone on Little Dipper can paste your address and ask to connect. You decide every request.'],
  ['off', 'Only people I invite', 'Requests by address are turned away. An invite link from you always works.'],
];

/** Who can ask to connect by your address. Separate from the Connect button on your public page. */
function WhoCanAsk() {
  const { run } = useAction();
  const { data, reload } = useAsync(() => get<{ connectRequests: 'anyone' | 'off' }>('/api/public-profile'), []);
  if (!data) return null;
  return (
    <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
      <div className="card-kicker">Who can ask to connect</div>
      <div className="text-muted" style={{ fontSize: 13 }}>Nothing is shared until you approve a request and choose what to share.</div>
      <div role="radiogroup" aria-label="Who can ask to connect" style={{ display: 'grid', gap: 4 }}>
        {ASK.map(([k, label, hint]) => (
          <button key={k} role="radio" aria-checked={data.connectRequests === k} className="bare" onClick={() => run(() => put('/api/public-profile', { connectRequests: k }), 'Saved').then(reload)} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '4px 0', textAlign: 'left' }}>
            <span style={{ width: 16, height: 16, borderRadius: '50%', border: '2px solid var(--color-accent)', background: data.connectRequests === k ? 'var(--color-accent)' : 'transparent', boxShadow: data.connectRequests === k ? 'inset 0 0 0 2px var(--color-neutral-100)' : undefined, flex: 'none', marginTop: 3 }} />
            <span><span style={{ display: 'block', fontSize: 14, fontWeight: 600 }}>{label}</span><span className="text-muted" style={{ fontSize: 12 }}>{hint}</span></span>
          </button>
        ))}
      </div>
    </div>
  );
}

function AddressTab() {
  const { node, tech, refresh } = useAdmin();
  const toast = useToast();
  const { run, busy } = useAction();
  const [domain, setDomain] = useState('');
  const [kit, setKit] = useState<{ a: string; b: string } | null>(null);
  const [params, setParams] = useSearchParams();
  // Arrived from Home's "Save your recovery kit": open the dialog straight away.
  useEffect(() => { if (params.get('kit') === '1') { setKit({ a: '', b: '' }); setParams({}, { replace: true }); } }, [params, setParams]);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  const [check, setCheck] = useState<{ txt: boolean; reachable: boolean } | null>(null);
  const a = node.addresses;
  const hostLabel = `Address from ${node.hosting.label === 'Self-hosted' ? 'your server' : node.hosting.label}`;
  const active = a.domainStatus === 'active';

  const rows = active
    ? [{ k: 'Web address', v: a.domain!, tag: tech ? 'TLS active' : 'Secure', cls: 'tag-accent-2' }, { k: hostLabel, v: addr(a.host), tag: 'Still works', cls: 'tag-neutral' }]
    : [{ k: hostLabel, v: addr(a.host), tag: 'Current', cls: 'tag-accent-2' }, { k: 'Custom domain', v: a.domain || 'None yet', tag: a.domain ? 'Waiting for DNS' : 'Optional', cls: 'tag-neutral' }];

  const downloadKit = async () => {
    if (!kit) return;
    if (kit.a !== kit.b) return toast("The passphrases don't match");
    const r = await run(() => post('/api/node/recovery-kit', { passphrase: kit.a }));
    if (r) {
      saveFile(`little-dipper-${node.id}.ldkit`, JSON.stringify(r, null, 2));
      setKit(null);
      toast('Recovery kit downloaded. Keep it and the passphrase somewhere safe, apart from your backups.');
      refresh();
    }
  };
  const connect = async () => {
    if (await run(() => patch('/api/node', { domain }), `Now point ${domain} here`)) refresh();
  };
  const checkDns = async () => {
    const r = await run(() => post<{ txt: boolean; reachable: boolean; node: { addresses: { domainStatus: string } } }>('/api/node/domain/check'));
    if (!r) return;
    setCheck(r);
    if (r.node.addresses.domainStatus === 'active') { toast(`${a.domain} connected. Your contacts were told automatically.`); refresh(); }
  };
  const removeDomain = () => setConfirm({
    title: active ? `Stop using ${a.domain}?` : `Cancel ${a.domain}?`,
    body: active ? `People will reach you at ${addr(a.host)} again. Your contacts are told automatically, and ${a.domain} redirects there for 90 days.` : 'You can connect a domain again any time.',
    cta: active ? 'Change domain' : 'Cancel domain',
    onConfirm: async () => { if (await run(() => patch('/api/node', { domain: null }))) refresh(); setConfirm(null); },
  });

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div className="card" style={{ padding: '22px 24px', gap: 10, background: 'var(--color-accent-2-100)' }}>
        <div className="card-kicker" style={{ color: 'var(--color-accent-2-800)' }}>Permanent identity</div>
        <div className="card-title" style={{ fontSize: 20 }}>Your ID never changes</div>
        <div style={{ fontSize: 14, color: 'var(--color-accent-2-900)', maxWidth: 620 }}>Contacts know you by this ID, not your web address. If your domain or IP address changes, their Little Dippers follow you automatically.</div>
        <div className="mono" style={{ fontSize: 13, background: 'var(--color-neutral-100)', borderRadius: 999, padding: '8px 16px', width: 'max-content', maxWidth: '100%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.id}</div>
        {tech && <div className="mono" style={{ fontSize: 12, color: 'var(--color-accent-2-800)' }}>Signing key {node.signingKey}</div>}
        <div style={{ fontSize: 13, color: 'var(--color-accent-2-800)', maxWidth: 620 }}>Keep your recovery kit somewhere safe. It's the only way to bring this ID, and every connection, to a new server.</div>
        <div style={{ fontSize: 13, fontWeight: 600, color: node.recoveryKit.due ? 'var(--color-accent-700)' : 'var(--color-accent-2-800)' }}>
          {node.recoveryKit.reason === 'never' ? 'You haven’t saved a recovery kit yet.' : node.recoveryKit.reason === 'key-changed' ? 'Your key changed since you saved your kit. Save a new one.' : `Recovery kit saved ${whenLabel(node.recoveryKit.savedAt!)}.`}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-primary" onClick={() => setKit({ a: '', b: '' })}>Download recovery kit</button>
          {tech && <button className="btn btn-secondary" disabled={busy} onClick={() => run(() => post<{ notified: string[] }>('/api/node/address-change/announce'), (r) => (r.notified.length ? `Told ${r.notified.length} connection${r.notified.length === 1 ? '' : 's'} your address` : 'No connections to tell yet'))}>Send address-change notice</button>}
        </div>
      </div>

      <WhoCanAsk />

      <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
        <div className="card-kicker">Where people find you</div>
        {rows.map((r) => (
          <div key={r.k} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--color-divider)', flexWrap: 'wrap' }}>
            <span className="text-muted" style={{ fontSize: 13 }}>{r.k}</span>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}><span className="mono" style={{ fontSize: 13 }}>{r.v}</span><span className={`tag ${r.cls}`}>{r.tag}</span></span>
          </div>
        ))}
        {active && <button className="btn btn-secondary" onClick={removeDomain} style={{ alignSelf: 'flex-start' }}>Change domain</button>}
      </div>

      {!active && (
        <div className="card" style={{ padding: '22px 24px', gap: 12 }}>
          <div className="card-kicker">Use your own domain</div>
          <div className="card-title" style={{ fontSize: 20 }}>Give your space a name people can remember</div>
          <div style={{ fontSize: 14, maxWidth: 620 }}>Right now people reach you at the address {node.hosting.label === 'Self-hosted' ? 'your server has' : `${node.hosting.label} gave you`}. If you own a domain (or buy one from Namecheap, GoDaddy, Squarespace…), we'll walk you through pointing it here. It takes about 10 minutes, plus time for the internet to catch up.</div>
          <div style={{ display: 'grid', gap: 8, maxWidth: 620 }}>
            <Step n={1}>Type the domain you want to use.</Step>
            <Step n={2}>We'll show you the settings to copy into your domain provider's site.</Step>
            <Step n={3}>We check and switch you over once it's working. Your host provides the secure certificate.</Step>
          </div>
          {!a.domain ? (
            <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }} onSubmit={(e) => { e.preventDefault(); connect(); }}>
              <input className="input" aria-label="Your domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="yourname.com" style={{ maxWidth: 280 }} />
              <button type="submit" className="btn btn-primary" disabled={busy || !domain.trim()}>Connect domain</button>
            </form>
          ) : (
            <>
              <div style={{ fontSize: 14 }}>Add these at your domain provider for <strong>{a.domain}</strong>:</div>
              <div style={{ overflowX: 'auto' }}>
                <table className="table mono" style={{ fontSize: 12.5 }}>
                  <thead><tr><th>Type</th><th>Name</th><th>Value</th></tr></thead>
                  <tbody>{a.records.filter((r) => r.type !== 'CNAME').map((r) => <tr key={r.type + r.name}><td>{r.type}</td><td>{r.name}</td><td style={{ overflowWrap: 'anywhere' }}>{r.value}</td></tr>)}</tbody>
                </table>
              </div>
              <div className="text-muted" style={{ fontSize: 12 }}>No ALIAS option at your provider? Use a CNAME on <span className="mono">www</span> instead, and also add it in your host's custom-domain settings.</div>
              {check && <div style={{ fontSize: 13, color: 'var(--color-accent-800)' }}>{!check.txt ? "We can't see the TXT record yet." : !check.reachable ? `The TXT record is there, but ${a.domain} doesn't reach this Little Dipper yet.` : 'All set.'} DNS changes can take up to an hour.</div>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-primary" disabled={busy} onClick={checkDns}>Check now</button>
                <button className="btn btn-ghost" onClick={removeDomain}>Use a different domain</button>
              </div>
            </>
          )}
        </div>
      )}

      {tech && a.domain && (
        <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
          <div className="card-kicker">DNS records</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="table mono" style={{ fontSize: 12.5 }}>
              <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead>
              <tbody>{a.records.map((r) => <tr key={r.type + r.name}><td>{r.type}</td><td>{r.name}</td><td>{r.value}</td><td><span className={`tag ${active ? 'tag-accent-2' : 'tag-neutral'}`}>{active ? 'Verified' : 'Waiting'}</span></td></tr>)}</tbody>
            </table>
          </div>
        </div>
      )}

      {kit && (
        <Dialog title="Download recovery kit" onClose={() => setKit(null)} actions={<>
          <button className="btn btn-secondary" onClick={() => setKit(null)}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || kit.a.length < 10 || kit.a !== kit.b} onClick={downloadKit}>Download</button>
        </>}>
          <div className="dialog-body">The kit holds your signing key and backup key, encrypted with a passphrase you choose. You'll need both the file and the passphrase to restore.</div>
          <div className="field"><label htmlFor="k1">Passphrase (10+ characters)</label><input id="k1" className="input" type="password" autoComplete="new-password" value={kit.a} onChange={(e) => setKit({ ...kit, a: e.target.value })} /></div>
          <div className="field"><label htmlFor="k2">Again</label><input id="k2" className="input" type="password" autoComplete="new-password" value={kit.b} onChange={(e) => setKit({ ...kit, b: e.target.value })} /></div>
          {/* Said here, next to the boxes: a toast at the bottom of the screen is easy to miss, so Download just seemed to do nothing. */}
          {kit.b.length > 0 && kit.a !== kit.b && <div role="alert" style={{ color: 'var(--color-accent-700)', fontSize: 13 }}>The two passphrases don’t match yet.</div>}
          {kit.a.length > 0 && kit.a.length < 10 && <div className="text-muted" style={{ fontSize: 13 }}>{10 - kit.a.length} more character{10 - kit.a.length === 1 ? '' : 's'} to go.</div>}
        </Dialog>
      )}
      {confirm && <Confirm cfg={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}

/** A day as people say it: "Jan 20", with the year only when it isn't this year. */
const day = (iso: string) => { const d = new Date(iso); return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) }); };

/**
 * The hosting plan, on nodes Big Dipper hosts. Adding a card and managing billing happen on Stripe's own secure pages,
 * which send the owner straight back here: no outside code ever runs inside a Little Dipper.
 */
/**
 * The pay window: Stripe's form, on Big Dipper's pay page, shown in a window here. A different site, so the browser
 * walls it off from everything in this app (and this app's security policy allows no other outside page). When it
 * says "complete", we don't take its word: the node asks Big Dipper what actually happened.
 */
export function PayWindow({ onDone, onClose, onFallback }: { onDone: (session: string) => void; onClose: () => void; onFallback: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [origin, setOrigin] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  useEffect(() => {
    post<{ clientSecret?: string; payUrl?: string }>('/api/node/billing/checkout', { embedded: true })
      .then((r) => {
        if (!r.clientSecret || !r.payUrl) throw new Error('no pay window');
        setOrigin(new URL(r.payUrl).origin);
        setSrc(`${r.payUrl}#cs=${encodeURIComponent(r.clientSecret)}&origin=${encodeURIComponent(location.origin)}`);
      })
      .catch((e: Error) => setTrouble(e.message || 'The pay window couldn’t open.'));
  }, []);
  useEffect(() => {
    if (!origin) return;
    const on = (e: MessageEvent) => {
      if (e.origin !== origin || (e.data as { source?: string })?.source !== 'big-dipper-pay') return;
      const d = e.data as { status: string; session?: string };
      if (d.status === 'complete' && d.session) onDone(d.session);
      if (d.status === 'error') setTrouble('Stripe’s form couldn’t load here.');
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, [origin, onDone]);
  return (
    <Dialog title="Add a card" onClose={onClose} width={560} actions={<>
      <button className="btn btn-ghost" onClick={onFallback} style={{ fontSize: 13 }}>Use Stripe’s own page instead</button>
      <button className="btn btn-secondary" onClick={onClose}>Close</button>
    </>}>
      {trouble && <div role="alert" className="dialog-body">{trouble} You can use Stripe’s own page instead.</div>}
      {src && !trouble && <iframe title="Stripe’s secure card form" src={src} allow="payment *" style={{ width: '100%', height: 620, border: 0, borderRadius: 12, background: '#fff' }} />}
      {!src && !trouble && <div className="dialog-body text-muted">Opening Stripe’s secure form…</div>}
      <div className="text-muted" style={{ fontSize: 12 }}>Stripe’s form runs in its own sealed window: it can’t see anything else in your Little Dipper.</div>
    </Dialog>
  );
}

function YourPlan() {
  const { node, refresh } = useAdmin();
  const toast = useToast();
  const { run, busy } = useAction();
  const [params, setParams] = useSearchParams();
  const [b, setB] = useState(node.billing);
  const [going, setGoing] = useState(false);
  const [paying, setPaying] = useState(false);
  const paid = async (session: string) => {
    setPaying(false);
    const r = await post<typeof node.billing>('/api/node/billing/confirm', { session }).catch(() => null);
    if (r) { setB(r); const p = r.available ? r.plan : null; toast(p?.nextCharge ? `You're all set. Your first charge is ${day(p.nextCharge)}.` : "You're all set."); refresh(); }
  };
  useEffect(() => {
    if (!node.billing.available) return;
    const back = params.get('billing');
    const session = params.get('session');
    if (back) setParams({}, { replace: true });
    (async () => {
      if (back === 'done' && session) {
        const r = await post<typeof node.billing>('/api/node/billing/confirm', { session }).catch(() => null);
        if (r) { setB(r); const p = r.available ? r.plan : null; toast(p?.nextCharge ? `You're all set. Your first charge is ${day(p.nextCharge)}.` : "You're all set."); refresh(); return; }
      }
      if (back === 'cancelled') toast('No card added. Nothing has changed.');
      const r = await get<typeof node.billing>('/api/node/billing').catch(() => null);
      if (r) setB(r);
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!b.available) return null;
  const p = b.plan;
  const go = async (path: string) => {
    setGoing(true);
    const r = await run(() => post<{ url: string }>(path));
    if (r && (r as { url?: string }).url) window.location.href = (r as { url: string }).url; else setGoing(false);
  };
  const price = p?.price || '$10 a month';
  const amber = !!p && (p.state === 'past_due' || p.state === 'needs_card');
  let title = 'Your plan'; let body = 'Checking your plan…'; let action: 'add' | 'manage' | null = null;
  if (p) {
    if (p.state === 'past_due') { title = 'Your last payment didn’t go through'; body = 'Update your card to keep your Little Dipper running. Nothing is lost.'; action = 'manage'; }
    else if (p.state === 'needs_card') { title = 'Your free month has ended'; body = `Add a card to keep your Little Dipper running: ${price}. Nothing is lost while you decide.`; action = 'add'; }
    else if (p.endsAt) { title = `Ends ${day(p.endsAt)}`; body = 'You cancelled. Your Little Dipper keeps running until then, and you can change your mind any time before.'; action = 'manage'; }
    else if (p.state === 'trial' && !p.card) { title = p.trialEnd ? `Free until ${day(p.trialEnd)}` : 'Free trial'; body = `Then ${price}. Add a card now and nothing is charged until ${p.trialEnd ? day(p.trialEnd) : 'your trial ends'}.`; action = 'add'; }
    else if (p.state === 'trial') { title = p.trialEnd ? `Free until ${day(p.trialEnd)}` : 'Free trial'; body = `Then ${price} on the card you added.${p.nextCharge ? ` Your first charge is ${day(p.nextCharge)}.` : ''}`; action = 'manage'; }
    else { title = price; body = p.nextCharge ? `Your next charge is ${day(p.nextCharge)}.` : 'Thank you for keeping Little Dipper going.'; action = 'manage'; }
  }
  return (
    <div className="card" style={{ padding: '24px 26px', gap: 12, background: amber ? 'var(--color-accent-100)' : 'var(--color-accent-2-100)' }}>
      <div className="card-kicker">Your plan</div>
      <div className="card-title" style={{ fontSize: 22 }}>{title}</div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>{body}</div>
      {action && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className={`btn ${action === 'add' || amber ? 'btn-primary' : 'btn-secondary'}`} disabled={busy || going} onClick={() => (action === 'add' && b.available && b.payOrigin ? setPaying(true) : go(action === 'add' ? '/api/node/billing/checkout' : '/api/node/billing/portal'))}>
            {going ? 'Opening Stripe…' : action === 'add' ? 'Add a card' : p?.state === 'past_due' ? 'Update your card' : 'Manage billing'}
          </button>
          <span className="text-muted" style={{ fontSize: 13 }}>{action === 'add' ? (b.payOrigin ? `Stripe’s secure form, right here.${p?.state === 'trial' ? ' Nothing is charged until your trial ends.' : ''}` : 'On Stripe’s secure page. You come straight back here.') : 'Change your card, see receipts or cancel, on Stripe’s secure page.'}</span>
        </div>
      )}
      {paying && <PayWindow onDone={paid} onClose={() => setPaying(false)} onFallback={() => { setPaying(false); go('/api/node/billing/checkout'); }} />}
      <div className="text-muted" style={{ fontSize: 12, maxWidth: 640 }}>Payments are handled by Stripe, through its Link service, so your statement reads LINK.COM* BIG DIPPER. Your card never touches your Little Dipper or Big Dipper.</div>
    </div>
  );
}

function HostingTab() {
  const { node, tech, refresh } = useAdmin();
  const { run, busy } = useAction();
  const u = node.update;
  const rows: [string, string][] = [
    ['Provider', node.hosting.label],
    ...(node.hosting.region ? [['Region', node.hosting.region] as [string, string]] : []),
    ['Version', node.version + (node.update.available ? ' · update ready' : '')],
    ...(tech ? [['Database', `${node.hosting.store} · ${count(node.hosting.documents, 'document')}`], ['Claimed', node.claimedAt ? longDate(node.claimedAt) : '—']] as [string, string][] : [['Stored', count(node.hosting.documents, 'record')]] as [string, string][]),
  ];
  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <YourPlan />
      <EmailIn />
      <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
        <div className="card-kicker">Hosting</div>
        {rows.map(([k, v]) => <div key={k} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--color-divider)', fontSize: 14, flexWrap: 'wrap' }}><span className="text-muted">{k}</span><span>{v}</span></div>)}
      </div>
      <div className="card" style={{ padding: '22px 24px', gap: 10, background: 'var(--color-accent-100)' }}>
        <div className="card-kicker">{u.available ? 'Update available' : 'Up to date'}</div>
        <div className="card-title">Little Dipper {u.available ? u.latest : u.current}</div>
        <div className="card-body">{u.available ? `${u.notes || 'A new release is ready.'} A backup is taken before updating.` : "You're on the latest release we know about."}</div>
        {u.available && <button className="btn btn-primary" disabled={busy} onClick={async () => { if (await run(() => post('/api/node/update'), `Updating to ${u.latest}. This takes a few minutes.`)) refresh(); }} style={{ alignSelf: 'flex-start' }}>Update now</button>}
      </div>
    </div>
  );
}

type Backup = { _id: string; at: string; size: number; documents: number; reason: string; available: boolean; offsiteAt?: string };

/**
 * Sealed copies at a second company (nodes Big Dipper hosts only). On by default; the owner can turn it off and,
 * if they like, delete what's there. Calm facts, no warnings: what goes, where, who can open it, what we can see.
 */
/** Email in: the node's own address. Only email from the owner gets in, checked from the message's signatures. */
function EmailIn() {
  const { node } = useAdmin();
  const toast = useToast();
  const e = node.email;
  if (!e?.available) return null;
  return (
    <div className="card" style={{ padding: '24px 26px', gap: 12 }}>
      <div className="card-kicker">Email in</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span className="card-title" style={{ fontSize: 20, wordBreak: 'break-all' }}>{e.address}</span>
        <button className="btn btn-secondary" style={{ fontSize: 13 }} onClick={async () => { await copy(e.address); toast('Address copied'); }}>Copy</button>
      </div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>
        Forward bills, receipts and confirmations here and they’re filed in Documents, ready to search.{' '}
        {e.from.length
          ? <>Only email from you gets in: {e.from.join(', ')}.</>
          : <>Only email from you gets in, so first add the address you’ll forward from:</>}
      </div>
      {!e.from.length && <ForwardFrom />}
      <details style={{ fontSize: 14, maxWidth: 640 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Have Gmail send them automatically</summary>
        <ol style={{ margin: '10px 0 0', paddingLeft: 20, display: 'grid', gap: 6 }}>
          <li>In Gmail, open Settings → <b>Forwarding and POP/IMAP</b> → <b>Add a forwarding address</b>, and enter {e.address}.</li>
          <li>Gmail sends a confirmation here. It shows up on your Home: press <b>Confirm</b>.</li>
          <li>Make a filter for what you want here (for example, mail from your electricity company), and choose <b>Forward it to</b> {e.address}.</li>
        </ol>
      </details>
      <div className="text-muted" style={{ fontSize: 13 }}>{e.lastAt ? `Last email filed ${whenLabel(e.lastAt)} · ${count(e.count, 'email')} so far.` : 'Nothing emailed in yet.'} Emails pass through Cloudflare on their way here and aren’t kept anywhere else.</div>
    </div>
  );
}

function SecondCompany() {
  const { node, refresh } = useAdmin();
  const { run, busy } = useAction();
  const [asking, setAsking] = useState(false);
  const o = node.offsite;
  if (!o.available) return null;
  const set = async (enabled: boolean, deleteExisting = false) => {
    const msg = enabled ? 'Sealed copies turned on' : deleteExisting ? 'Turned off, and the copies there deleted' : 'Turned off';
    if (await run(() => put('/api/node/backups/offsite', { enabled, deleteExisting }), msg)) { setAsking(false); refresh(); }
  };
  const amber = o.enabled && o.failures > 0;
  const status = !o.enabled ? 'Off'
    : o.failures > 1 ? `No copy for ${o.failures} nights`
    : o.failures === 1 ? 'Last night’s copy didn’t go out'
    : o.lastAt ? `Sealed copy sent ${whenLabel(o.lastAt)}`
    : 'The first sealed copy goes out with tonight’s backup';
  return (
    <div className="card" style={{ padding: '24px 26px', gap: 12, background: amber ? 'var(--color-accent-100)' : 'var(--color-accent-2-100)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div className="card-kicker">At a second company</div>
        <Toggle on={o.enabled} label="Keep a sealed copy at a second company" onChange={() => (o.enabled ? setAsking(true) : set(true))} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span aria-hidden style={{ width: 10, height: 10, borderRadius: '50%', background: !o.enabled ? 'var(--color-neutral-400, #999)' : amber ? 'var(--color-accent-500)' : 'var(--color-accent-2)' }} />
        <span className="card-title" style={{ fontSize: 20 }}>{status}</span>
      </div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>
        {o.enabled
          ? <>Every night a sealed copy of your backup goes to {o.place}, a different company from the one running your server. Only your recovery kit can open it.{amber && o.lastAt ? ` The last one went out ${whenLabel(o.lastAt)}; it tries again with the next backup.` : amber ? ' It tries again with the next backup.' : ''}</>
          : <>Turned off. Your nightly backups stay on your Little Dipper, and on any device you save them to.</>}
      </div>
      <div className="text-muted" style={{ fontSize: 13, maxWidth: 640 }}>What we can see: when each copy arrives, and how big it is. Never what’s in it. Copies are kept 30 days.</div>
      {asking && (
        <Dialog title="Turn off sealed copies?" onClose={() => setAsking(false)} actions={<>
          <button className="btn btn-secondary" onClick={() => setAsking(false)}>Cancel</button>
          <button className="btn btn-secondary" disabled={busy} onClick={() => set(false, false)}>Turn off</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => set(false, true)}>Turn off and delete them</button>
        </>}>
          <div className="dialog-body">If this server is lost, only the copies on your devices can bring your Little Dipper back.</div>
          <div className="dialog-body">The copies already at {o.place} expire within 30 days, or you can delete them now.</div>
        </Dialog>
      )}
    </div>
  );
}

/**
 * Copies on the owner's own device: nightly backups live on the same disk as the node, so one
 * dead disk would take both. The story first, then the controls, as on Settings → Big Dipper.
 */
function OnThisDevice() {
  const { node, refresh } = useAdmin();
  const { run, busy } = useAction();
  const dev = node.deviceBackup;
  const d = useDeviceBackup(refresh);
  const status = dev.lastAt
    ? `Last saved here ${whenLabel(dev.lastAt)}${dev.via === 'folder' ? ', automatically' : ''}`
    : 'No copy on a device yet';
  return (
    <div className="card" style={{ padding: '24px 26px', gap: 12, background: dev.due ? 'var(--color-accent-100)' : 'var(--color-accent-2-100)' }}>
      <div className="card-kicker">On this device</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span aria-hidden style={{ width: 10, height: 10, borderRadius: '50%', background: dev.due ? 'var(--color-accent-500)' : 'var(--color-accent-2)' }} />
        <span className="card-title" style={{ fontSize: 20 }}>{status}</span>
      </div>
      <div style={{ fontSize: 14, maxWidth: 640 }}>
        {node.offsite.available && node.offsite.healthy
          ? <>A sealed copy already goes to a second company each night. A copy here too means your life never depends on any company, us included.</>
          : <>Your Little Dipper backs itself up every night, but those copies sit on the same disk as everything else. Keep one here too, so a lost server never means lost records.</>}
        {d.supported ? ' Pick a folder once and each new backup is saved there whenever this app is open. A folder synced by iCloud Drive, Dropbox or OneDrive keeps them safe off this computer too.' : ' This browser can only download them; Chrome and Edge can also save to a folder automatically.'}
      </div>
      {d.folderName && (
        <div style={{ fontSize: 13 }}>
          {d.needsPermission ? <>Saving to <b>{d.folderName}</b> is paused until you allow it again.</> : <>Saving each new backup to <b>{d.folderName}</b>. The newest 14 are kept.</>}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {d.supported && !d.folderName && <button className="btn btn-primary" disabled={busy} onClick={() => run(d.choose, 'Saving backups to that folder')}>Save automatically to a folder…</button>}
        {d.needsPermission && <button className="btn btn-primary" disabled={busy} onClick={() => run(d.allow, 'Saving again')}>Allow saving to {d.folderName}</button>}
        <button className={`btn ${d.supported && !d.folderName ? 'btn-secondary' : d.needsPermission ? 'btn-secondary' : 'btn-primary'}`} disabled={busy} onClick={() => run(d.download, 'Backup saved to this device')}>Download a backup now</button>
        {d.folderName && <button className="btn btn-ghost" onClick={d.stop}>Stop saving to {d.folderName}</button>}
      </div>
      <div className="text-muted" style={{ fontSize: 12, maxWidth: 640 }}>
        The file is encrypted with your Little Dipper’s key, so it’s safe to keep anywhere. To restore it on a new server you also need your recovery kit and its passphrase: keep those somewhere else, like a password manager.
      </div>
      {node.recoveryKit.due && (
        <div style={{ fontSize: 13, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <b style={{ color: 'var(--color-accent-700)' }}>{node.recoveryKit.reason === 'key-changed' ? 'Your recovery kit is out of date,' : 'You haven’t saved a recovery kit yet,'} so these backups can’t be restored anywhere else.</b>
          <Link className="btn btn-secondary" to="/admin/settings/address?kit=1" style={{ fontSize: 13 }}>Save your recovery kit</Link>
        </div>
      )}
    </div>
  );
}
function BackupsTab() {
  const toast = useToast();
  const nav = useNavigate();
  const { node, refresh } = useAdmin();
  const { run, busy } = useAction();
  const offsite = node.offsite.available;
  const { data, reload } = useAsync(() => get<{ items: Backup[]; schedule: string; destination: string }>('/api/node/backups'), []);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  if (!data) return <Loading />;
  const saveRow = (b: Backup) => run(() => downloadBackup(b), 'Saved to this device').then(() => refresh());
  const exportAll = async () => {
    const r = await fetch('/api/export', { credentials: 'same-origin' });
    if (!r.ok) return toast('Export failed');
    const name = `little-dipper-export-${new Date().toISOString().slice(0, 10)}.jsonl`;
    saveFile(name, await r.text(), 'application/x-ndjson');
    toast(`Exported · ${name}`);
  };
  const restore = (b: Backup) => setConfirm({
    title: `Restore the backup from ${whenLabel(b.at)}?`,
    body: `Everything goes back to how it was then (${count(b.documents, 'document')}). A safety backup of right now is taken first.`,
    cta: 'Restore',
    onConfirm: async () => { if (await run(() => post(`/api/node/backups/${b._id}/restore`), 'Backup restored')) { setConfirm(null); refresh(); nav('/admin'); } },
  });
  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <SecondCompany />
      <OnThisDevice />
      <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
        <div className="card-kicker">Schedule</div>
        <div style={{ fontSize: 15 }}>{data.schedule}</div>
        <div className="text-muted mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>Destination: {data.destination}</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          <button className="btn btn-primary" disabled={busy} onClick={async () => { if (await run(() => post('/api/node/backups'), 'Backup complete')) { reload(); refresh(); } }}>Back up now</button>
          <button className="btn btn-secondary" onClick={exportAll}>Export everything (JSON)</button>
          <a className="btn btn-secondary" href="/api/export/documents" download>Download documents (.tar)</a>
        </div>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="table">
          <thead><tr><th>Backup</th><th>Size</th><th>Documents</th>{offsite && <th>Second company</th>}<th></th></tr></thead>
          <tbody>
            {data.items.map((b) => (
              <tr key={b._id}>
                <td>{whenLabel(b.at)}{b.reason !== 'scheduled' && <span className="text-muted" style={{ fontSize: 12 }}> · {b.reason.replace('-', ' ')}</span>}</td>
                <td>{bytes(b.size)}</td><td>{b.documents}</td>
                {offsite && <td>{b.offsiteAt ? <span title={`Sent ${whenLabel(b.offsiteAt)}`}>✓</span> : <span className="text-muted">–</span>}</td>}
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{b.available ? <>
                  <button className="btn btn-ghost" onClick={() => saveRow(b)} style={{ fontSize: 13 }}>Download</button>
                  <button className="btn btn-ghost" onClick={() => restore(b)} style={{ fontSize: 13 }}>Restore</button>
                </> : <span className="text-muted" style={{ fontSize: 12 }}>File missing</span>}</td>
              </tr>
            ))}
            {data.items.length === 0 && <tr><td colSpan={offsite ? 5 : 4} className="text-muted" style={{ fontSize: 14 }}>No backups yet. The first nightly backup runs at 03:00.</td></tr>}
          </tbody>
        </table>
      </div>
      {confirm && <Confirm cfg={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}

type Security = { passkeys: { id: string; label: string; createdAt: string; lastUsedAt: string | null }[]; password: boolean; totp: boolean; recoveryCodes: { total: number; unused: number } };
function SecurityTab() {
  const toast = useToast();
  const nav = useNavigate();
  const { run, busy } = useAction();
  const { data, reload } = useAsync(() => get<Security>('/api/auth/security'), []);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [fallback, setFallback] = useState<{ step: 'pw' | 'totp'; pw: string; pw2: string; otpauth?: string; secret?: string; code: string } | null>(null);
  const [transfer, setTransfer] = useState<{ url: string; expiresAt: string } | null>(null);
  const [resetText, setResetText] = useState<string | null>(null);
  if (!data) return <Loading />;
  const fallbackOn = data.password && data.totp;

  const addPasskey = async () => {
    try {
      const { challengeId, options } = await post('/api/auth/passkeys/register/options');
      const response = await startRegistration({ optionsJSON: options });
      await post('/api/auth/passkeys/register', { challengeId, response });
      toast('Passkey added');
      reload();
    } catch (e) {
      toast((e as Error).name === 'NotAllowedError' ? 'Passkey creation was cancelled' : (e as Error).message);
    }
  };
  const fallbackNext = async () => {
    if (!fallback) return;
    if (fallback.step === 'pw') {
      if (fallback.pw !== fallback.pw2) return toast("The passwords don't match");
      if (!(await run(() => put('/api/auth/password', { password: fallback.pw })))) return;
      const t = await run(() => post<{ otpauth: string; secret: string }>('/api/auth/totp/setup'));
      if (t) setFallback({ ...fallback, step: 'totp', otpauth: t.otpauth, secret: t.secret });
    } else if (await run(() => post('/api/auth/totp/enable', { code: fallback.code }), 'Password sign-in is on')) {
      setFallback(null);
      reload();
    }
  };

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div className="card" style={{ padding: '22px 24px', gap: 10 }}>
        <div className="card-kicker">Passkeys</div>
        {data.passkeys.map((p) => (
          <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--color-divider)', fontSize: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <span>{p.label}</span>
            <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <span className="text-muted">Added {longDate(p.createdAt)}</span>
              {(data.passkeys.length > 1 || fallbackOn) && <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={() => setConfirm({ title: `Remove ${p.label}?`, body: "That device won't be able to sign in any more.", cta: 'Remove', onConfirm: async () => { if (await run(() => del(`/api/auth/passkeys/${encodeURIComponent(p.id)}`), 'Passkey removed')) reload(); setConfirm(null); } })}>Remove</button>}
            </span>
          </div>
        ))}
        <button className="btn btn-secondary" onClick={addPasskey} style={{ alignSelf: 'flex-start' }}>Add passkey</button>
      </div>

      <div className="card" style={{ padding: '22px 24px', gap: 8 }}>
        <div className="card-kicker">Fallback sign-in</div>
        <div style={{ fontSize: 14 }}>Password + authenticator app · {fallbackOn ? 'on' : 'off'}</div>
        <div style={{ fontSize: 14 }}>Recovery codes · {data.recoveryCodes.unused} of {data.recoveryCodes.total} unused</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {fallbackOn
            ? <button className="btn btn-secondary" onClick={() => setConfirm({ title: 'Turn off password sign-in?', body: 'You will sign in with a passkey or a recovery code only.', cta: 'Turn off', onConfirm: async () => { if (await run(() => post('/api/auth/fallback/disable'), 'Password sign-in is off')) reload(); setConfirm(null); } })}>Turn off password sign-in</button>
            : <button className="btn btn-secondary" onClick={() => setFallback({ step: 'pw', pw: '', pw2: '', code: '' })}>Set up password sign-in</button>}
          <button className="btn btn-secondary" onClick={() => setConfirm({ title: 'Regenerate recovery codes?', body: 'Your current codes stop working immediately.', cta: 'Regenerate', onConfirm: async () => { const r = await run(() => post<{ codes: string[] }>('/api/auth/recovery-codes')); setConfirm(null); if (r) { setCodes(r.codes); reload(); } } })}>Regenerate recovery codes</button>
        </div>
      </div>

      <div style={{ borderRadius: 32, border: '2px solid var(--color-accent-300)', padding: '22px 24px', display: 'grid', gap: 10 }}>
        <div className="card-kicker">Danger zone</div>
        <div style={{ fontSize: 14 }}>Transfer ownership issues a new claim link to another person and removes your access when they claim.</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => setConfirm({ title: 'Transfer ownership?', body: "We'll create a link that's valid for 24 hours. Whoever completes setup with it becomes the owner, and your passkeys and sessions stop working. Your data stays.", cta: 'Create transfer link', onConfirm: async () => { const r = await run(() => post<{ url: string; expiresAt: string }>('/api/node/transfer')); setConfirm(null); if (r) setTransfer(r); } })}>Transfer ownership</button>
          <button className="btn btn-secondary" onClick={() => setResetText('')} style={{ color: 'var(--color-accent-700)' }}>Reset node to unclaimed</button>
        </div>
      </div>

      {codes && (
        <Dialog title="New recovery codes" onClose={() => setCodes(null)} actions={<>
          <button className="btn btn-secondary" onClick={() => { saveFile('little-dipper-recovery.txt', `Little Dipper recovery codes\nEach code works once.\n\n${codes.join('\n')}\n`, 'text/plain'); toast('Codes saved as little-dipper-recovery.txt'); }}>Download codes</button>
          <button className="btn btn-primary" onClick={() => setCodes(null)}>Done</button>
        </>}>
          <div className="dialog-body">Store these somewhere safe. Each one signs you in once. They won't be shown again.</div>
          <div className="mono" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(130px,1fr))', gap: 8, fontSize: 14 }}>
            {codes.map((c) => <div key={c} style={{ background: 'var(--color-neutral-100)', borderRadius: 999, padding: '8px 14px', textAlign: 'center' }}>{c}</div>)}
          </div>
        </Dialog>
      )}

      {fallback && (
        <Dialog title="Set up password sign-in" onClose={() => setFallback(null)} actions={<>
          <button className="btn btn-secondary" onClick={() => setFallback(null)}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || (fallback.step === 'pw' ? fallback.pw.length < 12 : fallback.code.length < 6)} onClick={fallbackNext}>{fallback.step === 'pw' ? 'Continue' : 'Turn on'}</button>
        </>}>
          {fallback.step === 'pw' ? (
            <>
              <div className="dialog-body">For when you don't have a passkey device with you. You'll also need a code from an authenticator app.</div>
              <div className="field"><label htmlFor="p1">Password (12+ characters)</label><input id="p1" className="input" type="password" autoComplete="new-password" value={fallback.pw} onChange={(e) => setFallback({ ...fallback, pw: e.target.value })} /></div>
              <div className="field"><label htmlFor="p2">Again</label><input id="p2" className="input" type="password" autoComplete="new-password" value={fallback.pw2} onChange={(e) => setFallback({ ...fallback, pw2: e.target.value })} /></div>
            </>
          ) : (
            <>
              <div className="dialog-body">Scan this with your authenticator app, then enter the 6-digit code it shows.</div>
              <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
                <QR text={fallback.otpauth!} size={140} />
                <div className="mono text-muted" style={{ fontSize: 12, overflowWrap: 'anywhere', flex: 1, minWidth: 160 }}>Can't scan? Enter this key:<br />{fallback.secret}</div>
              </div>
              <div className="field"><label htmlFor="tc">6-digit code</label><input id="tc" className="input mono" inputMode="numeric" autoComplete="one-time-code" value={fallback.code} onChange={(e) => setFallback({ ...fallback, code: e.target.value })} placeholder="000 000" style={{ letterSpacing: '.2em', fontSize: 18 }} /></div>
            </>
          )}
        </Dialog>
      )}

      {transfer && (
        <Dialog title="Transfer link" onClose={() => setTransfer(null)} actions={<>
          <button className="btn btn-secondary" onClick={() => setTransfer(null)}>Done</button>
          <button className="btn btn-primary" onClick={async () => { await copy(transfer.url); toast('Transfer link copied'); }}>Copy link</button>
        </>}>
          <div className="dialog-body">Give this to the new owner. It works once and expires {longDate(transfer.expiresAt)}. You keep access until they finish setup.</div>
          <div className="mono" style={{ fontSize: 12, background: 'var(--color-neutral-100)', borderRadius: 16, padding: '10px 14px', overflowWrap: 'anywhere' }}>{transfer.url}</div>
        </Dialog>
      )}

      {resetText !== null && (
        <Dialog title="Reset to unclaimed?" onClose={() => setResetText(null)} actions={<>
          <button className="btn btn-secondary" onClick={() => setResetText(null)}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || resetText !== 'RESET'} onClick={async () => { if (await run(() => post('/api/node/reset', { confirm: 'RESET' }))) nav('/', { replace: true }); }}>Reset</button>
        </>}>
          <div className="dialog-body">This deletes the owner, all your data, contacts and keys, and prints a new claim link to the server logs. Your permanent ID stays. A backup is taken first.</div>
          <div className="field"><label htmlFor="rs">Type RESET to confirm</label><input id="rs" className="input mono" value={resetText} onChange={(e) => setResetText(e.target.value)} /></div>
        </Dialog>
      )}
      {confirm && <Confirm cfg={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}
