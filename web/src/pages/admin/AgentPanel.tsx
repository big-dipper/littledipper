/**
 * Agent permissions and agent ID, on an assistant's page: what it may do for you out in the world, what always asks
 * you first, and what the people and sites it contacts learn about you. One sentence first, with Pause; the rest
 * behind "Show details" (owner, Dec 28: humans are going to be using this).
 */
import { useState } from 'react';
import { ago, get, post, put, type PartyDetail } from '../../api';
import { Toggle, useAction, useAsync } from '../../ui';

type Setting = 'always' | 'ask' | 'off';
type Policy = {
  purposes: string[]; facts: Record<string, Setting>; paused: boolean; actingAs: string;
  identity: { verified: boolean; name: string | null; nameVerified: boolean };
};
type Catalog = {
  purposes: { id: string; label: string; text: string; starter: boolean; checkingSitesOnly: boolean }[];
  exceptions: { n: number; id: string; label: string; onceOnly: boolean }[];
  facts: { key: string; label: string; default: Setting }[];
};
type LinkRow = { id: string; recipient: string; summary: string; kind: 'message' | 'request'; createdAt: string; opens: number; state: 'active' | 'withdrawn' | 'expired'; model: string | null };

const SETTINGS: [Setting, string][] = [['always', 'Always'], ['ask', 'Ask each time'], ['off', 'Off']];
const listed = (xs: string[]) => xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;

export default function AgentPanel({ c }: { c: PartyDetail }) {
  const { run, busy } = useAction();
  const { data, reload } = useAsync(() => Promise.all([
    get<Policy>(`/api/parties/${c.id}/agent`), get<Catalog>('/api/agent/catalog'), get<{ items: LinkRow[] }>(`/api/agent/links?party=${c.id}`),
  ]), [c.id]);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  if (!data) return null;
  const [p, cat, links] = data;
  const name = c.name.replace(/ \(in Little Dipper\)$/, '');
  const save = async (body: Partial<Policy>, msg = 'Saved') => { if (await run(() => put(`/api/parties/${c.id}/agent`, body), msg)) reload(); };
  const mine = cat.purposes.filter((x) => p.purposes.includes(x.id));
  const others = cat.purposes.filter((x) => !p.purposes.includes(x.id));
  const sees = cat.facts.filter((f) => p.facts[f.key] !== 'off' && f.key !== 'name');
  const who = `${p.identity.name ?? 'Your name'}${p.identity.nameVerified ? ' ✓ Verified' : ' (not verified)'}`;

  const sentence = p.paused
    ? `Paused. ${name} can’t do anything for you out in the world until you turn it back on.`
    : mine.length
      ? `${name} can ${listed(mine.map((x) => x.label.toLowerCase()))} for you, and asks you first for anything else. Sites see ${who}.`
      : `${name} asks you before doing anything for you out in the world. Sites see ${who}.`;

  return (
    <section className="card" style={{ padding: '20px 22px', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>Agent permissions</h3>
        <span style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
          <Toggle on={!p.paused} disabled={busy} onChange={() => save({ paused: !p.paused }, p.paused ? 'Turned back on' : 'Paused')} label="On" />
          {p.paused ? 'Paused' : 'On'}
        </span>
      </div>
      <p style={{ margin: 0, fontSize: 15, lineHeight: 1.5 }}>{sentence}</p>
      <button className="btn btn-ghost" style={{ alignSelf: 'flex-start', paddingLeft: 0 }} onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Show details'}</button>

      {open && (
        <div style={{ display: 'grid', gap: 20 }}>
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>It may</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {mine.map((x) => (
                <span key={x.id} className="tag tag-accent" title={x.text} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', padding: '6px 12px', fontSize: 13.5 }}>
                  {x.label}
                  <button aria-label={`Remove ${x.label}`} className="btn-link" disabled={busy} onClick={() => save({ purposes: p.purposes.filter((y) => y !== x.id) }, 'Removed')} style={{ border: 0, background: 'none', cursor: 'pointer', padding: 0, fontSize: 15, lineHeight: 1 }}>×</button>
                </span>
              ))}
              {others.length > 0 && <button className="tag" onClick={() => setAdding(!adding)} style={{ padding: '6px 12px', fontSize: 13.5, cursor: 'pointer', border: '1px dashed var(--color-divider)', background: 'none' }}>+ Add</button>}
            </div>
            {adding && (
              <div style={{ display: 'grid', gap: 6 }}>
                {others.map((x) => (
                  <button key={x.id} className="btn btn-secondary" disabled={busy} style={{ justifyContent: 'flex-start', textAlign: 'left', display: 'grid', gap: 2 }}
                    onClick={async () => { await save({ purposes: [...p.purposes, x.id] }, `Added ${x.label}`); setAdding(false); }}>
                    <span style={{ fontWeight: 600 }}>{x.label}</span>
                    <span className="text-muted" style={{ fontSize: 12.5, fontWeight: 400 }}>{x.text}</span>
                  </button>
                ))}
              </div>
            )}
            {mine.some((x) => x.checkingSitesOnly) && <div className="text-muted" style={{ fontSize: 12.5 }}>Free accounts only on sites that check agent IDs. Anywhere else, it asks you.</div>}
          </div>

          <div style={{ borderRadius: 16, background: 'var(--color-neutral-100)', border: '1px solid var(--color-divider)', padding: '14px 16px', display: 'grid', gap: 6 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Always asks you first</div>
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 3, fontSize: 13.5 }}>
              {cat.exceptions.map((e) => <li key={e.id}>{e.label}{e.onceOnly ? '' : '. You can allow it once or add it to the permissions'}</li>)}
            </ol>
            <div className="text-muted" style={{ fontSize: 12.5 }}>You answer on your Little Dipper with your passkey.</div>
          </div>

          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Agent ID: what sites and people see</div>
            {!p.identity.verified && <div className="text-muted" style={{ fontSize: 13 }}>Your identity isn’t verified, so they see your name marked “not verified” and nothing else. <a href="/admin/settings/identity">Verify my identity</a></div>}
            {cat.facts.map((f) => {
              const verifiedRow = p.identity.verified;
              const value = f.key === 'name' ? (p.identity.name ?? '—') : null;
              return (
                <div key={f.key} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: 10, alignItems: 'center', padding: '6px 0', borderTop: '1px solid var(--color-divider)' }}>
                  <div style={{ display: 'grid', gap: 1 }}>
                    <span style={{ fontSize: 14 }}>{f.label}{value ? `: ${value}` : ''}</span>
                    <span className="text-muted" style={{ fontSize: 12 }}>{f.key === 'name' ? (p.identity.nameVerified ? '✓ Matches your ID' : 'Not verified') : verifiedRow ? '✓ Verified' : 'Not verified: not shown'}</span>
                  </div>
                  <select className="input" aria-label={f.label} value={p.facts[f.key]} disabled={busy} onChange={(e) => save({ facts: { ...p.facts, [f.key]: e.target.value as Setting } })} style={{ width: 'auto', fontSize: 13.5 }}>
                    {SETTINGS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </div>
              );
            })}
            <div className="text-muted" style={{ fontSize: 12.5 }}>
              Sites see: Sent by {who}{p.identity.verified && sees.length ? `, ${sees.map((f) => f.label.toLowerCase()).join(', ')}` : ''}. Vouched for by your Little Dipper, via {p.actingAs}.
            </div>
          </div>

          <div style={{ display: 'grid', gap: 6 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>What it sent with your agent ID</div>
            {!links.items.length && <div className="text-muted" style={{ fontSize: 13 }}>Nothing yet.</div>}
            {links.items.slice(0, 8).map((l) => (
              <div key={l.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: 10, alignItems: 'center', fontSize: 13.5, padding: '6px 0', borderTop: '1px solid var(--color-divider)' }}>
                <div style={{ display: 'grid', gap: 1 }}>
                  <span>{l.summary}</span>
                  <span className="text-muted" style={{ fontSize: 12 }}>{l.kind === 'message' ? `Message to ${l.recipient}` : `Request to ${l.recipient}`} · {ago(l.createdAt)}{l.model ? ` · ${l.model}` : ''}{l.opens ? ` · opened ${l.opens} ${l.opens === 1 ? 'time' : 'times'}` : ''}{l.state !== 'active' ? ` · ${l.state}` : ''}</span>
                </div>
                {l.state === 'active' && <button className="btn btn-ghost" style={{ fontSize: 12.5 }} disabled={busy} onClick={() => run(() => post(`/api/agent/links/${l.id}/withdraw`, {}), 'Withdrawn').then(reload)}>Withdraw</button>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
