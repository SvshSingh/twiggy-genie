import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, chat, LABEL, type Cart, type Group, type Me, type Order } from './api.js';
import { Settings } from './Account.js';
import { GroupPanel, Split } from './Group.js';
import { canListen, listen, speak, stopSpeaking } from './voice.js';

interface Step { id: string; name: string; args: any; ok?: boolean; result?: any; ms?: number }
interface Msg { from: 'you' | 'genie' | 'update'; text: string; steps: Step[]; preview?: any; error?: boolean; /** false: this preview was already answered or replaced */ waiting?: boolean }

const STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const TOOL: Record<string, string> = { search_restaurants: 'Searched restaurants', get_menu: 'Read a menu', add_to_cart: 'Added to cart', update_cart_item: 'Changed the cart', view_cart: 'Checked the cart', preview_order: 'Prepared the preview', place_order: 'Placed the order', track_order: 'Checked the order', cancel_order: 'Cancelled the order', get_usual_orders: 'Looked up your usuals' };

const NEW_CHAT = 'twiggy-new-chat'; // set by "New chat" until the first message, so a reload does not bring the old one back
const bold = (t: string): ReactNode[] => t.split(/\*\*(.+?)\*\*/g).map((x, i) => (i % 2 ? <strong key={i}>{x}</strong> : x));

function outcome(s: Step) {
  if (s.ok === undefined) return 'working…';
  if (!s.ok) return s.result?.error?.message ?? 'failed';
  const r = s.result;
  if (s.name === 'search_restaurants') return `${r.total_restaurants} restaurants${r.hidden_for_your_safety.length ? `; hidden: ${r.hidden_for_your_safety.map((h: any) => `${h.dishes} ${h.dishes === 1 ? 'dish' : 'dishes'} (${h.reason})`).join(', ')}` : ''}`;
  if (s.name === 'place_order') return r.message;
  const total = r.total ?? r.cart?.total;
  return total !== undefined ? `total ₹${total}` : 'done';
}
const Trace = ({ steps, live }: { steps: Step[]; live: boolean }) => <details className="trace" open={live}>
  <summary>{live ? 'Working' : 'How Genie got here'} · {steps.length} {steps.length === 1 ? 'step' : 'steps'}</summary>
  <ol>{steps.map(s => <li key={s.id} className={s.ok === false ? 'bad' : ''}><details><summary>{s.ok === false ? `Refused: ${s.name}` : TOOL[s.name] ?? s.name} <span>{outcome(s)}</span></summary>
    <pre>{JSON.stringify({ tool: s.name, arguments: s.args, result: s.result, ms: s.ms }, null, 1)}</pre></details></li>)}</ol>
</details>;

export function Chat({ me, setMe }: { me: Me; setMe: (m: Me | null) => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]), [text, setText] = useState(''), [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null), [order, setOrder] = useState<Order | null>(null), [group, setGroup] = useState<Group | null>(null);
  const [settings, setSettings] = useState(false), [voiceOut, setVoiceOut] = useState(false), [listening, setListening] = useState(false), [cartError, setCartError] = useState('');
  const [ideas, setIdeas] = useState<string[]>([]), [ready, setReady] = useState(false), [panel, setPanel] = useState(false);
  const conv = useRef<string>(undefined), end = useRef<HTMLDivElement>(null), stopMic = useRef<() => void>(undefined);

  const refreshCart = useCallback(() => { api<Cart>('/cart').then(setCart, () => {}); api<Group | null>('/group').then(setGroup, () => {}); }, []);
  const refreshOrder = useCallback(() => { api<Order>('/orders/latest').then(setOrder, () => {}); }, []);
  useEffect(() => {
    refreshCart(); refreshOrder();
    const es = new EventSource('/api/events');
    es.onopen = () => { refreshCart(); refreshOrder(); }; // catch up after a dropped connection
    es.onmessage = m => {
      const e = JSON.parse(m.data);
      if (e.type === 'cart') refreshCart();
      if (e.type === 'order') { refreshOrder(); setMsgs(x => [...x, { from: 'update', text: `${e.restaurant}: ${LABEL[e.status]}`, steps: [] }]); }
    };
    return () => { es.close(); stopSpeaking(); };
  }, [refreshCart, refreshOrder]);
  useEffect(() => {
    if (sessionStorage.getItem(NEW_CHAT)) return setReady(true);
    api<{ id: string | null; messages: Msg[] }>('/conversations/latest').then(c => { if (c.id && !conv.current) { conv.current = c.id; setMsgs(x => (x.length ? x : c.messages)); } }, () => {}).finally(() => setReady(true));
  }, []);
  const empty = !msgs.length;
  useEffect(() => { if (empty) api<string[]>('/suggestions').then(setIdeas, () => {}); }, [empty, me]);
  function newChat() { stopSpeaking(); conv.current = undefined; setMsgs([]); sessionStorage.setItem(NEW_CHAT, '1'); }
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs]);

  async function send(message: string) {
    message = message.trim();
    if (!message || busy) return;
    stopSpeaking(); setText(''); setBusy(true); setPanel(false); sessionStorage.removeItem(NEW_CHAT);
    const id = {}; // order updates may arrive mid-answer, so find our own message by reference, not position
    let mine: Msg & { key?: object } = { from: 'genie', text: '', steps: [], key: id } as any;
    setMsgs(x => [...x, { from: 'you', text: message, steps: [] }, mine]);
    const update = (p: Partial<Msg>) => { mine = { ...mine, ...p }; const now = mine; setMsgs(x => x.map(m => ((m as any).key === id ? now : m))); };
    try {
      await chat(message, conv.current, e => {
        if (e.type === 'conversation') conv.current = e.id;
        else if (e.type === 'text') update({ text: mine.text + e.text });
        else if (e.type === 'text_reset') update({ text: '' });
        else if (e.type === 'tool_start') update({ steps: [...mine.steps, { id: e.id, name: e.name, args: e.args }] });
        else if (e.type === 'tool_end') { update({ steps: mine.steps.map(s => (s.id === e.id ? { ...s, ok: e.ok, result: e.result, ms: e.ms } : s)) }); if (e.result?.status === 'PLACED') refreshOrder(); }
        else if (e.type === 'preview') update({ preview: e.preview });
        else if (e.type === 'error') update({ text: e.message, error: true });
      });
      if (voiceOut && !mine.error) speak(mine.text);
    } catch (e) { update({ text: (e as Error).message, error: true }); }
    setBusy(false); refreshCart();
  }
  function mic() {
    if (listening) return stopMic.current?.();
    stopSpeaking(); setListening(true);
    stopMic.current = listen(setText, final => { setListening(false); if (final) { setVoiceOut(true); void send(final); } });
  }
  const setQty = (id: string, quantity: number) => api<Cart>(`/cart/items/${id}`, 'PATCH', { quantity }).then(c => { setCart(c); setCartError(''); }, e => setCartError(e.message));
  const last = msgs.findLast(m => m.from !== 'update');
  /** Genie only knows "Friend 1"; this page can show the name they typed. */
  const named = (t: string) => t.replace(/\bFriend \d+\b/g, l => group?.friends.find(f => f.label === l)?.name ?? l);
  const count = cart && [...cart.items, ...(cart.friends ?? []).flatMap(f => f.items)].reduce((n, i) => n + i.quantity, 0) || 0;
  const active = order && !['DELIVERED', 'CANCELLED'].includes(order.status);
  const glance = [active && `Order: ${LABEL[order.status]!.toLowerCase()}`, count > 0 && `Cart: ${count} ${count === 1 ? 'item' : 'items'}, ₹${cart!.total}`].filter(Boolean).join(' · ');

  return <div className="app">
    <header><b className="brand">Twiggy Genie</b><span className="who">{me.city} · {me.diet}{me.allergens.length ? ` · no ${me.allergens.join(', ').replace('_', ' ')}` : ''}</span>
      {!empty && <button disabled={busy} onClick={newChat}>New chat</button>}
      <button onClick={() => { stopSpeaking(); setVoiceOut(!voiceOut); }} aria-pressed={voiceOut}>Read aloud: {voiceOut ? 'on' : 'off'}</button>
      <button onClick={() => setSettings(true)}>Profile</button>
      <button onClick={async () => { await api('/auth/logout', 'POST').catch(() => {}); sessionStorage.removeItem(NEW_CHAT); setMe(null); }}>Log out</button></header>

    <main className="chat">
      <div className="stream" aria-live="polite">
        {empty && ready && <div className="empty"><h1>What are you hungry for{me.email ? `, ${me.name.split(' ')[0]}` : ''}?</h1><p>Hindi, English or a mix all work.</p><div className="ideas">{ideas.map(i => <button key={i} onClick={() => send(i)}>{i}</button>)}</div></div>}
        {msgs.map((m, i) => m.from === 'update' ? <p key={i} className="update">{m.text}</p> : <article key={i} className={m.from + (m.error ? ' failed' : '')}>
          {m.steps.length > 0 && <Trace steps={m.steps} live={busy && m === last && !m.text} />}
          {m.text ? <p>{bold(named(m.text))}</p> : m.from === 'genie' && busy && !m.steps.length && <p className="thinking">Thinking…</p>}
          {m.preview && <div className="preview"><h3>{m.preview.cart.restaurant.name}</h3>
            <ul>{m.preview.cart.items.map((x: any) => <li key={x.dish_id}><span>{x.quantity} × {x.name}</span><span>₹{x.line_total}</span></li>)}</ul>
            {m.preview.cart.friends?.filter((f: any) => f.items.length).map((f: any) => <div key={f.friend}><small>{named(f.friend)}</small><ul>{f.items.map((x: any) => <li key={x.dish_id}><span>{x.quantity} × {x.name}</span><span>₹{x.line_total}</span></li>)}</ul></div>)}
            <p className="total"><span>Total</span><span>₹{m.preview.cart.total}</span></p>
            <p>About {m.preview.cart.eta_minutes} min to {m.preview.cart.delivery_address}</p>
            {m.preview.cart.warnings.map((w: string) => <p key={w} className="warn">{named(w)}</p>)}
            {m === last && !busy && m.waiting !== false && <div className="row"><button className="primary" onClick={() => send('yes')}>Yes, order it</button><button onClick={() => send('no, not yet')}>Not yet</button></div>}</div>}
        </article>)}
        <div ref={end} />
      </div>
      {glance && <button className="glance" onClick={() => setPanel(true)}><span>{glance}</span><b>View</b></button>}
      <form className="compose" onSubmit={e => { e.preventDefault(); void send(text); }}>
        <input aria-label="Message Genie" placeholder={listening ? 'Listening…' : 'Something spicy under ₹300, no peanuts'} value={text} maxLength={1000} onChange={e => setText(e.target.value)} />
        {canListen && <button type="button" onClick={mic} aria-pressed={listening}>{listening ? 'Stop' : 'Speak'}</button>}
        <button className="primary" disabled={busy || !text.trim()}>Send</button>
      </form>
    </main>

    <aside className={panel ? 'open' : ''}>
      <button className="close" onClick={() => setPanel(false)}>Back to chat</button>
      {order && <section className="order"><h2>{LABEL[order.status]}</h2><p>{order.restaurant} · ₹{order.total} · about {order.eta_minutes} min</p>
        {order.status !== 'CANCELLED' && <ol className="stages" aria-label="Order progress">{STAGES.map((s, i) => <li key={s} className={i < STAGES.indexOf(order.status) || order.status === 'DELIVERED' ? 'done' : i === STAGES.indexOf(order.status) ? 'now' : ''} aria-current={i === STAGES.indexOf(order.status) ? 'step' : undefined}>{LABEL[s]}</li>)}</ol>}
        {group?.state === 'ordered' && group.order_id === order.order_id && <Split group={group} />}
        {order.can_cancel && <button onClick={() => api<Order>(`/orders/${order.order_id}/cancel`, 'POST').then(setOrder, refreshOrder)}>Cancel order</button>}</section>}
      <section><h2>Cart</h2>
        {!cart?.total ? <p>Nothing here yet. Ask Genie for something.</p> : <>
          <p>{cart.restaurant?.name}</p>
          <ul className="items">{cart.items.map(i => <li key={i.dish_id}><span className={`mark ${i.veg_type}`} role="img" aria-label={i.veg_type} /><span className="name">{i.name}</span>
            <span className="qty"><button aria-label={`One less ${i.name}`} onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>{i.quantity}<button aria-label={`One more ${i.name}`} onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button></span><span>₹{i.line_total}</span></li>)}</ul>
          {group?.state === 'open' && group.total > group.your_total && <p className="total sub"><span>Friends' dishes</span><span>₹{group.total - group.your_total}</span></p>}
          <p className="total"><span>Total</span><span>₹{cart.total}</span></p><p>About {cart.eta_minutes} min to {cart.delivery_address}</p>
          {cart.warnings.map(w => <p key={w} className="warn">{named(w)}</p>)}
          <button className="primary" disabled={busy} onClick={() => send('Show me the order preview')}>Review order</button></>}
        {cartError && <p className="error" role="alert">{cartError}</p>}
      </section>
      <GroupPanel group={group} cart={cart} setGroup={setGroup} refresh={refreshCart} />
    </aside>
    {settings && <Settings me={me} onSaved={m => { setMe(m); refreshCart(); }} onClose={() => setSettings(false)} />}
  </div>;
}
