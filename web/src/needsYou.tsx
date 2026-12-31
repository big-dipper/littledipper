/**
 * "Needs you": everything waiting for the owner to act, from wherever it comes. One list, shown on Home and in the
 * action bar, so dealing with something in one place clears it in both (they reload together through `version`).
 */
import { useNavigate } from 'react-router-dom';
import { get, initials, longDate, post, whenLabel, type AuditEvent } from './api';
import { useAction, useAsync } from './ui';
import { fetchCatalog, fmtDate } from './life';
import { useAdmin } from './pages/admin/Layout';
import { useDeviceBackup } from './deviceBackup';
import { sayWhen } from './quickAdd';

export type Action = { label: string; go: () => void; quiet?: boolean };
export type NeedsYouItem = { key: string; initials: string; title: string; sub: string; actions: Action[] };

type TaskAsk = { messageId: string; party: { id: string; name: string }; title: string; due: string | null; at: string };
type Attention = { domain: string; id: string; title: string; part: string; kind?: 'expiry' | 'deadline' | 'trip'; date: string; expired: boolean };

export function useNeedsYou(): { items: NeedsYouItem[] | null } {
  const { node, refresh, version } = useAdmin();
  const nav = useNavigate();
  const { run } = useAction();
  const device = useDeviceBackup(refresh);
  const { data } = useAsync(() => Promise.all([
    get<{ items: { _id: string; contactId: string; fromNode: string; peerName: string }[] }>('/api/federation/requests?status=pending&direction=in'),
    get<{ items: TaskAsk[] }>('/api/tasks/requests'),
    get<{ items: { id: string; by: string; keyId: string }[] }>('/api/reviews'),
    get<{ items: Attention[] }>('/api/attention?days=90'),
    fetchCatalog(),
    get<{ items: { key: string }[] }>('/api/profile'),
    get<{ items: { id: string; assistant: string; summary: string; reason: string }[] }>('/api/agent/oks').catch(() => ({ items: [] })),
  ]), [version]);
  if (!data) return { items: null };
  const [reqs, asks, reviews, attention, catalog, profile, oks] = data;
  // A new owner fills in a few basics first; the rest of My data is theirs to find.
  const basics = ['lives_in', 'born', 'phone', 'email'].filter((k) => profile.items.some((l) => l.key === k)).length;
  const answer = (a: TaskAsk, ans: 'accepted' | 'not_now') => run(() => post(`/api/tasks/requests/${a.messageId}`, { answer: ans }), ans === 'accepted' ? 'Added to your tasks' : `${a.party.name.split(' ')[0]} will see you can’t take this one`).then(refresh);

  const items: NeedsYouItem[] = [
    // An assistant asked to do something for you that needs your OK first (agent permissions).
    ...oks.items.map((o) => ({ key: `ok-${o.id}`, initials: initials(o.assistant), title: `${o.assistant.replace(/ \(in Little Dipper\)$/, '')} needs your OK`, sub: `${o.summary} · ${o.reason}`, actions: [{ label: 'Review', go: () => nav(`/ok/${o.id}`) }] })),
    ...reqs.items.map((r) => ({
      key: r._id, initials: initials(r.peerName), title: `${r.peerName} wants to connect`, sub: r.fromNode, actions: [{ label: 'Review', go: () => nav(`/admin/relationships/${r.contactId}`) }],
    })),
    // Someone asked you to do something: answer here; it shows in your conversation with them either way.
    ...asks.items.map((a) => ({
      key: `ask-${a.messageId}`, initials: initials(a.party.name), title: `${a.party.name.split(' ')[0]} asked you to: ${a.title}`, sub: a.due ? sayWhen(a.due, null) : `Asked ${whenLabel(a.at)}`,
      actions: [{ label: 'Accept', go: () => answer(a, 'accepted') }, { label: 'Not now', quiet: true, go: () => answer(a, 'not_now') }],
    })),
    // Changes an assistant proposed, waiting for your approval: one line per assistant.
    ...[...new Map(reviews.items.map((r) => [r.keyId, r])).values()].map((r) => {
      const n = reviews.items.filter((x) => x.keyId === r.keyId).length;
      return { key: `review-${r.keyId}`, initials: initials(r.by), title: `${r.by} suggested ${n === 1 ? 'a change' : `${n} changes`}`, sub: 'Nothing is saved until you approve it', actions: [{ label: 'Review', go: () => nav('/admin/review') }] };
    }),
    ...attention.items.slice(0, 3).map((a) => ({
      key: a.id + a.part, initials: initials(catalog.find((d) => d.id === a.domain)?.label.replace('&', '') || a.domain),
      title: a.kind === 'trip' ? a.title : a.kind === 'deadline' ? `${a.part}: ${a.title}` : `${a.title} ${a.expired ? 'has expired' : 'expires soon'}`,
      sub: a.kind === 'deadline' && a.expired ? `Passed ${fmtDate(a.date)}` : `${a.part} ${fmtDate(a.date)}`, actions: [{ label: 'Open', go: () => nav(`/admin/life/${a.domain}`) }],
    })),
    // A connection the node ended for safety, and assistants whose sign-in a restore left behind: reconnect from its page.
    ...node.endedForSafety.map((x) => ({ key: `safety-${x.party}`, initials: '!', title: `${x.name} was disconnected for safety`, sub: 'An old sign-in of its was used again, which can mean it was copied. Reconnect it from the assistant if this was you.', actions: [{ label: 'Open', go: () => nav(`/admin/relationships/${x.party}`) }] })),
    ...node.reconnect.map((x) => ({ key: `reconnect-${x.party}`, initials: '↻', title: `Reconnect ${x.name}`, sub: 'Your Little Dipper was restored, so it needs to sign in again. Your choices for it are kept.', actions: [{ label: 'How', go: () => nav(`/admin/relationships/${x.party}`) }] })),
    // The recovery kit first: without it, no backup can be restored anywhere else.
    ...(node.recoveryKit.due ? [{ key: 'recovery-kit', initials: 'K', title: 'Save your recovery kit', sub: node.recoveryKit.reason === 'key-changed' ? 'Your key changed since you saved one' : 'To move your Little Dipper to a new server. Not the same as your sign-in codes', actions: [{ label: 'Save', go: () => nav('/admin/settings/address?kit=1') }] }] : []),
    // Hosting: the free trial ending without a card, or a payment that didn't go through. Never before the last week.
    ...(node.billing.available && node.billing.nudge && node.billing.nudge !== 'paused' && node.billing.plan ? [{
      key: 'billing', initials: '$',
      title: node.billing.nudge === 'past_due' ? 'Your last hosting payment didn’t go through' : node.billing.nudge === 'needs_card' ? 'Your free month has ended' : `Your free month ends ${node.billing.daysLeft !== null && node.billing.daysLeft <= 1 ? 'tomorrow' : `in ${node.billing.daysLeft} days`}`,
      sub: node.billing.nudge === 'trial_ending' ? 'Add a card and nothing is charged until then'
        : `${node.billing.nudge === 'past_due' ? 'Update your card' : 'Add a card'} to keep your Little Dipper running${node.billing.plan.pausedAt ? `. It pauses on ${longDate(node.billing.plan.pausedAt)}; nothing is lost` : ''}`,
      actions: [{ label: node.billing.nudge === 'past_due' ? 'Update' : 'Add card', go: () => nav('/admin/settings/hosting') }],
    }] : []),
    // Gmail asked to confirm forwarding to this node's address: one click, then it's done.
    ...(node.email?.available && node.email.confirm ? [((c) => ({
      key: 'gmail-confirm', initials: '@', title: 'Confirm Gmail forwarding',
      sub: `Gmail is checking you asked to forward email to your Little Dipper${c.code ? `. Code: ${c.code}` : ''}`,
      actions: [
        ...(c.url ? [{ label: 'Confirm', go: () => { window.open(c.url!, '_blank', 'noopener'); void post('/api/node/email/confirm-done', {}).then(refresh); } }] : []),
        { label: c.url ? 'Done' : 'Got it', quiet: true, go: () => run(() => post('/api/node/email/confirm-done', {}), 'Done').then(refresh) },
      ],
    }))(node.email.confirm)] : []),
    // News from Big Dipper for everyone it hosts, like a price or terms change at least 30 days ahead. Until dismissed.
    ...(node.billing.available && node.billing.notice ? [((x) => ({
      key: `notice-${x.id}`, initials: 'i', title: 'News about your hosting', sub: x.text,
      actions: [
        ...(x.url ? [{ label: 'Read', go: () => { window.open(x.url!, '_blank', 'noopener'); } }] : []),
        { label: 'Got it', quiet: true, go: () => run(() => post('/api/node/billing/notice', { id: x.id }), 'Dismissed').then(refresh) },
      ],
    }))(node.billing.notice)] : []),
    // Sealed copies at a second company that haven't gone out for a few nights (one miss shows only on the Backups page).
    ...(node.offsite.available && node.offsite.homeAlert ? [{ key: 'offsite', initials: '⇪', title: `Backups haven’t reached ${node.offsite.place} for ${node.offsite.failures} nights`, sub: 'Your nightly backups are fine here. The sealed copy at a second company isn’t going out', actions: [{ label: 'Open', go: () => nav('/admin/settings/backups') }] }] : []),
    // A backup on this device: asked for weekly, or when the browser paused saving to the chosen folder.
    ...(device.needsPermission ? [{ key: 'device-allow', initials: '⤓', title: `Allow saving backups to ${device.folderName}`, sub: 'Your browser paused it after a restart', actions: [{ label: 'Allow', go: () => run(device.allow, 'Saving backups again') }] }]
      : node.deviceBackup.due ? [{ key: 'device-backup', initials: '⤓', title: node.deviceBackup.lastAt ? 'Save a fresh backup to this device' : 'Keep a backup on this device', sub: node.deviceBackup.lastAt ? `Last saved here ${whenLabel(node.deviceBackup.lastAt)}` : 'So far your backups are only on your Little Dipper', actions: [{ label: 'Save', go: () => run(device.download, 'Backup saved to this device') }] }] : []),
    ...(basics < 2 ? [{ key: 'profile', initials: 'P', title: 'Fill in your profile', sub: 'Where you live, your birthday, how to reach you', actions: [{ label: 'Start', go: () => nav('/admin/life/profile') }] }] : []),
    ...(node.update.available ? [{ key: 'update', initials: '↑', title: `Update ${node.update.latest} is ready`, sub: 'Release notes in Settings', actions: [{ label: 'View', go: () => nav('/admin/settings/hosting') }] }] : []),
  ];
  return { items };
}

/** One thing waiting: who or what, a line of context, and its action(s). `compact` (action bar) puts actions underneath. */
export function NeedsYouRow({ item, compact = false }: { item: NeedsYouItem; compact?: boolean }) {
  const size = compact ? 32 : 38;
  const actions = (
    <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
      {item.actions.map((a) => (
        <button key={a.label} className={`btn ${a.quiet ? 'btn-ghost' : 'btn-primary'}`} onClick={a.go} style={{ fontSize: compact ? 12 : 13, padding: compact ? '5px 12px' : undefined }}>{a.label}</button>
      ))}
    </div>
  );
  return (
    <div style={{ display: 'flex', gap: compact ? 10 : 12, alignItems: compact ? 'flex-start' : 'center' }}>
      <span style={{ width: size, height: size, borderRadius: '50%', background: 'var(--color-accent-300)', display: 'grid', placeItems: 'center', fontSize: compact ? 12 : 13, flex: 'none' }}>{item.initials}</span>
      <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: compact ? 6 : 0 }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: compact ? 13.5 : 14 }}>{item.title}</div>
          <div className="text-muted" style={{ fontSize: 12 }}>{item.sub}</div>
        </div>
        {compact && actions}
      </div>
      {!compact && actions}
    </div>
  );
}

export type Update = { id: string; at: string; text: string; tone: AuditEvent['tone']; href?: string; notice?: boolean };

/**
 * "Updates": what happened without you, newest first. Notices (an assistant's month, an ended connection) and what
 * people and assistants did. Your own actions aren't here; they're in the activity log. Shown on Home and in the bar.
 */
export function useUpdates(limit = 6): Update[] | null {
  const { version, notices } = useAdmin();
  const { data } = useAsync(() => get<{ items: AuditEvent[] }>('/api/audit?limit=60'), [version]);
  if (!data) return null;
  return [
    ...notices.map((n) => ({ id: n.id, at: n.at, text: n.title, tone: 'system' as const, href: n.href, notice: true })),
    ...data.items.filter((a) => a.actor?.type !== 'owner' && (a.tone === 'peer' || a.tone === 'request')).map((a) => ({ id: a._id, at: a.at, text: a.text, tone: a.tone })),
  ].sort((x, y) => y.at.localeCompare(x.at)).slice(0, limit);
}
