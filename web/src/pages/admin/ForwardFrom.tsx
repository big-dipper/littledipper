/**
 * Email in: the one thing it needs before it works, asked right where the address is shown. The address you'll
 * forward from is saved to Contact methods, so it's also simply part of your data.
 */
import { useState } from 'react';
import { post } from '../../api';
import { useAction } from '../../ui';
import { useAdmin } from './Layout';

export function ForwardFrom({ compact = false }: { compact?: boolean }) {
  const { refresh } = useAdmin();
  const { run, busy } = useAction();
  const [value, setValue] = useState('');
  const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
  const save = async () => {
    if (await run(() => post('/api/data/contact_methods', { data: { kind: 'email', value: value.trim() } }), 'Saved. Email from that address gets in now')) refresh();
  };
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ok) void save(); }} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: compact ? 6 : 0 }}>
      <input className="input" type="email" autoComplete="email" aria-label="The email you’ll forward from" placeholder="The email you’ll forward from" value={value} onChange={(e) => setValue(e.target.value)} style={{ maxWidth: 320, flex: '1 1 220px' }} />
      <button className="btn btn-primary" type="submit" disabled={!ok || busy} style={{ fontSize: 13 }}>Save</button>
    </form>
  );
}
