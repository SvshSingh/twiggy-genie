import { useCallback, useEffect, useState } from 'react';
import { ALLERGENS, DIETS } from './Account.js';
import { api, LABEL } from './api.js';

interface Dish { id: string; name: string; veg_type: string; spice_level: number; allergens: string[]; price: number }
interface View { host: string | null; state: 'open' | 'ordered' | 'closed'; order_status: string | null; restaurant: string | null; left: number | null; menu: Dish[]; hidden: number;
  me: { name: string; diet: string; allergens: string[]; items: { dish_id: string; name: string; quantity: number; line_total: number }[]; total: number } | null }

/** The page behind an invite link. No account: a private key kept in this browser lets a friend change their own dishes. */
export function Join({ code }: { code: string }) {
  const store = `twiggy-friend-${code}`;
  const [key, setKey] = useState(() => localStorage.getItem(store) ?? ''), [view, setView] = useState<View | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const path = `/join/${encodeURIComponent(code)}`;
  const load = useCallback(() => api<View>(path, 'GET', undefined, key).then(setView, e => setError(e.message)), [path, key]);
  const over = view?.state === 'closed' || ['DELIVERED', 'CANCELLED'].includes(view?.order_status ?? '');
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { // only while someone is looking, so a forgotten tab does not keep the server busy
    if (over) return;
    const t = setInterval(() => { if (!document.hidden) void load(); }, 6000);
    return () => clearInterval(t);
  }, [load, over]);
  const act = async (fn: () => Promise<View>) => { setBusy(true); setError(''); try { setView(await fn()); } catch (e) { setError((e as Error).message); } setBusy(false); };
  const set = (id: string, quantity: number) => act(() => api<View>(`${path}/dishes/${id}`, 'PUT', { quantity }, key));

  if (!view) return <main className="join"><b className="brand">Twiggy Genie</b><p role={error ? 'alert' : undefined}>{error || 'Loading…'}</p></main>;
  const host = view.host ?? 'Your friend', me = view.me;
  const mine = me && me.items.length > 0 && <ul>{me.items.map(i => <li key={i.dish_id}><span>{i.quantity} × {i.name}</span><span>₹{i.line_total}</span></li>)}</ul>;
  if (view.state !== 'open') return <main className="join"><b className="brand">Twiggy Genie</b>
    <h1>{view.state === 'closed' ? 'This group order has ended' : view.order_status === 'CANCELLED' ? 'The order was cancelled' : `Order ${LABEL[view.order_status!]!.toLowerCase()}`}</h1>
    {view.state === 'closed' ? <p>Nothing you chose was ordered through this link.</p> : mine && <div className="preview"><h3>Your dishes</h3>{mine}<p className="total"><span>Your share</span><span>₹{me!.total}</span></p></div>}</main>;
  if (!me) return <main className="join"><b className="brand">Twiggy Genie</b>
    <h1>{host} invited you to order{view.restaurant ? ` from ${view.restaurant}` : ''}</h1>
    <form onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget);
      void act(async () => { const r = await api<{ key: string; view: View }>(path, 'POST', { name: f.get('name'), diet: f.get('diet'), allergens: f.getAll('allergens') }); localStorage.setItem(store, r.key); setKey(r.key); return r.view; }); }}>
      <label>Your name<input name="name" required maxLength={30} autoComplete="given-name" /></label>
      <label>Diet<select name="diet" defaultValue="veg">{DIETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      <fieldset><legend>Allergies</legend>{ALLERGENS.map(([v, l]) => <label key={v} className="chip"><input type="checkbox" name="allergens" value={v} />{l}</label>)}</fieldset>
      <small>{host} will see your name, diet and allergies. Dishes that don't suit you are left out of your menu.</small>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>See the menu</button>
    </form></main>;
  const qty = (id: string) => me.items.find(i => i.dish_id === id)?.quantity ?? 0;
  return <main className="join"><b className="brand">Twiggy Genie</b>
    <h1>{view.restaurant ?? `${host} is choosing a restaurant`}</h1>
    <p>{view.restaurant ? `Pick what you want, ${me.name}. ${host} places the order for everyone.` : 'The menu will appear here.'}</p>
    <ul className="menu">{view.menu.map(d => <li key={d.id}><span className={`mark ${d.veg_type}`} role="img" aria-label={d.veg_type} />
      <span className="name">{d.name}<small>₹{d.price}{d.spice_level >= 3 ? ' · spicy' : ''}{d.allergens.length ? ` · contains ${d.allergens.join(', ').replace(/_/g, ' ')}` : ''}</small></span>
      {qty(d.id) ? <span className="qty"><button disabled={busy} aria-label={`One less ${d.name}`} onClick={() => set(d.id, qty(d.id) - 1)}>−</button>{qty(d.id)}<button disabled={busy || qty(d.id) >= 10} aria-label={`One more ${d.name}`} onClick={() => set(d.id, qty(d.id) + 1)}>+</button></span>
        : <button disabled={busy} aria-label={`Add ${d.name}`} onClick={() => set(d.id, 1)}>Add</button>}</li>)}</ul>
    {view.hidden > 0 && <p><small>{view.hidden} {view.hidden === 1 ? 'dish is' : 'dishes are'} left out because of your diet or allergies.</small></p>}
    <div className="share">{error && <p className="error" role="alert">{error}</p>}
      <p className="total"><span>Your share</span><span>₹{me.total}</span></p>
      <small>{me.total ? 'Saved. You can change it until the order is placed.' : 'Nothing chosen yet.'}{view.left !== null ? ` ₹${Math.max(0, view.left)} left in the group's limit.` : ''}</small></div>
  </main>;
}
