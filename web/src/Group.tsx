import { useState } from 'react';
import { api, type Cart, type Group } from './api.js';

/** The host's side of a group order: invite, see who chose what, and who owes what. */
export function GroupPanel({ group, cart, setGroup, refresh }: { group: Group | null; cart: Cart | null; setGroup: (g: Group | null) => void; refresh: () => void }) {
  const [asking, setAsking] = useState(false), [error, setError] = useState(''), [copied, setCopied] = useState(false);
  const run = (p: Promise<unknown>) => { setError(''); return p.then(refresh, e => setError((e as Error).message)); };
  const open = group?.state === 'open';
  if (!open && !cart?.total) return null;
  const limit = cart?.limits.max_total ?? null;
  const form = <form onSubmit={e => { e.preventDefault(); const v = String(new FormData(e.currentTarget).get('max') ?? '');
    setError(''); api<Group>('/group', 'POST', { max_total: v ? Number(v) : null }).then(g => { setGroup(g); setAsking(false); refresh(); }, x => setError(x.message)); }}>
    <label>Limit for everyone together (₹)<input name="max" type="number" min={1} max={100000} defaultValue={limit ?? ''} placeholder="No limit" /></label>
    <div className="row"><button className="primary">{open ? 'Save limit' : 'Create invite link'}</button><button type="button" onClick={() => setAsking(false)}>Not now</button></div></form>;
  if (!open) return <section className="group">{asking ? <><h2>Order with friends</h2><p>They choose from the same restaurant. You place the order.</p>{form}</> : <button onClick={() => setAsking(true)}>Invite friends</button>}
    {error && <p className="error" role="alert">{error}</p>}</section>;

  const link = `${location.origin}/join/${group.code}`;
  async function share() {
    try {
      if (navigator.share) return await navigator.share({ title: 'Order with me on Twiggy', url: link });
      await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2500);
    } catch { /* closed the share sheet, or copying is not allowed: the link is still on screen */ }
  }
  return <section className="group"><h2>Friends</h2>
    <input readOnly aria-label="Invite link" value={link} onFocus={e => e.target.select()} />
    <button onClick={share}>{copied ? 'Copied' : 'Share invite link'}</button>
    {!group.friends.length && <p>Nobody has joined yet.</p>}
    {group.friends.map(f => <div key={f.id} className="friend"><p className="total"><span>{f.name}</span><span>₹{f.total}</span></p>
      <small>{f.diet}{f.allergens.length ? ` · no ${f.allergens.join(', ').replace(/_/g, ' ')}` : ''}</small>
      {f.items.length ? <ul>{f.items.map(i => <li key={i.dish_id}><span>{i.quantity} × {i.name}</span><span>₹{i.line_total}</span></li>)}</ul> : <small>Still choosing</small>}
      <button className="link" onClick={() => run(api(`/group/friends/${f.id}`, 'DELETE'))}>Remove {f.name}</button></div>)}
    <p><small>{limit ? `Limit for everyone: ₹${limit}.` : 'No spending limit.'}</small> {!asking && <button className="link" onClick={() => setAsking(true)}>Change limit</button>}</p>
    {asking && form}
    {error && <p className="error" role="alert">{error}</p>}
    <button className="link" onClick={() => run(api('/group', 'DELETE'))}>End group order and remove friends' dishes</button></section>;
}

/** After ordering: each person's share of the bill. */
export const Split = ({ group }: { group: Group }) => <div className="split"><h3>Who owes what</h3><ul>
  <li><span>You</span><span>₹{group.your_total}</span></li>{group.friends.filter(f => f.total > 0).map(f => <li key={f.id}><span>{f.name}</span><span>₹{f.total}</span></li>)}</ul></div>;
