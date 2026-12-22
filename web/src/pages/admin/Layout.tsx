import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apply, cached, normalise, useFollowDevice, type Appearance } from '../../appearance';
import { Link, NavLink, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { addr, ApiError, BIG_DIPPER, copy, get, initials, patch, post, type NodeInfo, type Owner } from '../../api';
import { Loading, useToast } from '../../ui';
import { Icon, type IconName } from '../../icons';
import { autoSave } from '../../deviceBackup';
import Paused from './Paused';
import ActionBar, { type Notice } from './ActionBar';

type Admin = {
  owner: Owner;
  appearance: Appearance;
  setAppearance: (a: Appearance) => void;
  node: NodeInfo;
  tech: boolean;
  setTech: (v: boolean) => void;
  pendingIn: number;
  unreadMessages: number;
  inboxDocs: number;
  pendingReview: number;
  refresh: () => void;
  /** Bumps whenever anything changes, so lists shown in two places (Home and the action bar) reload together. */
  version: number;
  notices: Notice[];
};
const AdminCtx = createContext<Admin>(null as never);
export const useAdmin = () => useContext(AdminCtx);

/** Everyday places first, setup last. Review only shows while something waits for you. */
const NAV: [string, string, IconName][] = [
  ['/admin', 'Home', 'home'], ['/admin/calendar', 'Calendar', 'calendar'], ['/admin/tasks', 'Tasks', 'tasks'], ['/admin/life/notes', 'Notes', 'notes'],
  ['/admin/messages', 'Messages', 'messages'], ['/admin/relationships', 'Relationships', 'contacts'], ['/admin/life', 'My data', 'data'], ['/admin/documents', 'Documents', 'documents'],
  ['/admin/review', 'Review', 'review'], ['/admin/public', 'Public profile', 'profile'], ['/admin/settings', 'Settings', 'settings'],
];
const DOCS: [string, string, IconName][] = [['/admin/reference/model', 'Data model', 'model'], ['/admin/reference/endpoints', 'Endpoints', 'endpoints']];

const Badge = ({ n }: { n: number }) => <span className="nav-badge">{n}</span>;

/** Whether the sidebar is folded to icons: a per-device convenience, so browser storage. */
const RAIL_KEY = 'ld.sidebar.rail';
function readRail() {
  try { return localStorage.getItem(RAIL_KEY) === '1'; } catch { return false; }
}

export default function AdminLayout() {
  const nav = useNavigate();
  const loc = useLocation();
  const toast = useToast();
  const [owner, setOwner] = useState<Owner | null>(null);
  const [node, setNode] = useState<NodeInfo | null>(null);
  const [pendingIn, setPendingIn] = useState(0);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [inboxDocs, setInboxDocs] = useState(0);
  const [pendingReview, setPendingReview] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [authError, setAuthError] = useState(false);
  const [n, setN] = useState(0);
  const [rail, setRail] = useState(readRail);
  const [look, setLook] = useState<Appearance>(cached);
  useFollowDevice(look);
  const toggleRail = () => setRail((v) => {
    try { localStorage.setItem(RAIL_KEY, v ? '0' : '1'); } catch { /* fine: just not remembered */ }
    return !v;
  });

  const load = useCallback(async () => {
    try {
      const [o, nd, reqs, unread, docs, reviews, ns] = await Promise.all([get<Owner>('/api/owner'), get<NodeInfo>('/api/node'), get('/api/federation/requests?status=pending&direction=in'), get<{ count: number }>('/api/messages/unread'), get<{ items: unknown[] }>('/api/documents?status=inbox'), get<{ items: unknown[] }>('/api/reviews'), get<{ items: Notice[] }>('/api/notifications')]);
      setOwner(o);
      // The look saved on your Little Dipper wins; before you've chosen one, this device's stays.
      // In the shared demo everyone is Maya, so each visitor's look stays on their own device.
      if (o.prefs.appearance && !nd.demo) { const a = normalise(o.prefs.appearance); setLook(a); apply(a); }
      setNode(nd);
      setPendingIn(reqs.items.length);
      setUnreadMessages(unread.count);
      setInboxDocs(docs.items.length);
      setPendingReview(reviews.items.length);
      setNotices(ns.items);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthError(true);
    }
  }, []);

  useEffect(() => { load(); }, [load, n, loc.pathname]);
  // While the app is open, save any new backup to the folder the owner chose on this device.
  useEffect(() => {
    const tick = () => autoSave().then((saved) => saved && setN((x) => x + 1));
    tick();
    const t = setInterval(tick, 30 * 60_000);
    return () => clearInterval(t);
  }, []);

  // Back to where you were going once you've signed in (an invite opened from someone's page, say).
  if (authError) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (!owner || !node) return <div style={{ padding: 48 }}><Loading /></div>;

  const tech = owner.prefs.showTechnical;
  const setTech = async (v: boolean) => {
    setOwner({ ...owner, prefs: { ...owner.prefs, showTechnical: v } });
    await patch('/api/owner', { prefs: { showTechnical: v } });
    if (!v && loc.pathname.startsWith('/admin/reference')) nav('/admin');
  };
  const setAppearance = (a: Appearance) => {
    setLook(a);
    apply(a);
    setOwner({ ...owner, prefs: { ...owner.prefs, appearance: a } });
    if (!node?.demo) patch('/api/owner', { prefs: { appearance: a } }).catch(() => { /* still shown here; saved next time */ });
  };
  const signOut = async () => {
    await post('/api/auth/logout');
    nav('/login', { replace: true });
  };
  const isOn = (to: string) => (to === '/admin' ? loc.pathname === '/admin' : to === '/admin/life' ? loc.pathname.startsWith(to) && !loc.pathname.startsWith('/admin/life/notes') : loc.pathname.startsWith(to));

  return (
    <AdminCtx.Provider value={{ owner, appearance: look, setAppearance, node, tech, setTech, pendingIn, unreadMessages, inboxDocs, pendingReview, refresh: () => setN((x) => x + 1), version: n, notices }}>
      <div className="shell">
        <aside className="sidebar" aria-label="Main" data-rail={rail ? '1' : '0'}>
          <div className="side-head" data-private>
            <span className="side-avatar" title={rail ? owner.name : undefined}>{initials(owner.name)}</span>
            <span className="side-name">{owner.name}</span>
            <button type="button" className="bare side-toggle" onClick={toggleRail} aria-expanded={!rail} aria-label={rail ? 'Expand sidebar' : 'Collapse sidebar'} title={rail ? 'Expand sidebar' : 'Collapse sidebar'}>
              <Icon name="collapse" size={18} />
            </button>
          </div>
          {/* One line: a long host address (little-dipper-production-ab12.up.railway.app) trails off; hover shows it, click copies it. */}
          <div className="text-muted mono brand-addr" data-private style={{ padding: '2px 10px 0 50px', fontSize: 11 }}>
            <button type="button" title={`${addr(node.address)} · click to copy`} onClick={async () => toast((await copy(node.address)) ? 'Address copied' : addr(node.address))}
              style={{ all: 'unset', cursor: 'pointer', display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{addr(node.address)}</button>
          </div>
          <div className="text-muted mono brand-addr" data-private style={{ padding: '2px 10px 14px 50px' }}>
            <button type="button" title={`${node.id} · click to copy`} onClick={async () => toast((await copy(node.id)) ? 'Node ID copied' : node.id)}
              style={{ all: 'unset', cursor: 'pointer', fontSize: 11, opacity: 0.75 }}>{node.id.slice(0, 8)}…{node.id.slice(-4)}</button>
          </div>
          {NAV.map(([to, label, icon]) => {
            const count = to === '/admin/relationships' ? pendingIn : to === '/admin/messages' ? unreadMessages : to === '/admin/documents' ? inboxDocs : to === '/admin/review' ? pendingReview : 0;
            if (to === '/admin/review' && !count && !isOn(to)) return null;
            return (
              <Link key={to} to={to} className="nav-pill" aria-current={isOn(to) ? 'page' : undefined}
                title={rail ? (count ? `${label} (${count})` : label) : undefined} aria-label={rail ? (count ? `${label} (${count})` : label) : undefined}>
                <Icon name={icon} className="nav-ico" />
                <span className="nav-label">{label}</span>
                {count > 0 && <Badge n={count} />}
              </Link>
            );
          })}
          {tech && (
            <>
              <div className="text-muted side-label" style={{ fontSize: 10, letterSpacing: '.1em', textTransform: 'uppercase', padding: '18px 14px 4px' }}>Build reference</div>
              {rail && <div className="side-rule" aria-hidden />}
              {DOCS.map(([to, label, icon]) => (
                <NavLink key={to} to={to} className="nav-pill" aria-current={isOn(to) ? 'page' : undefined} title={rail ? label : undefined} aria-label={rail ? label : undefined}>
                  <Icon name={icon} className="nav-ico" />
                  <span className="nav-label">{label}</span>
                </NavLink>
              ))}
            </>
          )}
          <div className="side-foot">
            <div className="side-who"><div style={{ fontSize: 13, fontWeight: 600 }}>Signed in</div><div className="text-muted" style={{ fontSize: 11 }}>{tech ? `Owner · ${owner.role}` : 'Owner'}</div></div>
            <button className="btn btn-ghost side-signout" onClick={signOut} title={rail ? 'Sign out' : undefined} aria-label="Sign out">
              <Icon name="signout" size={18} /><span className="nav-label">Sign out</span>
            </button>
          </div>
        </aside>
        <main className="main">
          {node?.demo && <DemoNotice />}
          {node?.billing.available && node.billing.plan?.paused ? <Paused /> : <Outlet />}
        </main>
        <ActionBar notices={notices} onGo={(href) => nav(href)} onDismiss={async (id) => { await post(`/api/notifications/${encodeURIComponent(id)}/dismiss`); setN((v) => v + 1); }} />
      </div>
    </AdminCtx.Provider>
  );
}

/** The hosted demo: say plainly what this is, once, at the top of every page. */
function DemoNotice() {
  return (
    <div className="demo-notice" role="note">
      <strong>You’re trying the shared demo.</strong> Everyone who visits is Maya, and it all resets every hour, so please don’t enter anything real.{' '}
      <a href={`${BIG_DIPPER}/get-started`}>Get your own Little Dipper</a>
    </div>
  );
}
