import { newId } from './auth.js';
import { assertOrderable, cartEta, cartHash, cartView, clearCart, lines, loadCart } from './cart.js';
import { config } from './config.js';
import type { Db, Queryable } from './db.js';
import { blockReasons, safeName, type Dish } from './domain.js';
import { AppError } from './errors.js';
import { emitTo } from './events.js';

export const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

/** A new confirmation replaces any earlier unused one, so only the latest preview can be ordered. */
async function issueConfirmation(q: Queryable, userId: string, hash: string, stage: number) {
  await q.query('UPDATE confirmations SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [userId]);
  const id = newId('conf', 16);
  const [row] = await q.query<{ expires_at: Date }>(`INSERT INTO confirmations(id,user_id,cart_hash,stage,expires_at) VALUES($1,$2,$3,$4, now() + $5 * interval '1 second') RETURNING expires_at`,
    [id, userId, hash, stage, config.confirmationTtlSeconds]);
  return { confirmation_id: id, expires_at: new Date(row!.expires_at).toISOString() };
}

export const previewOrder = (db: Db, userId: string) => db.tx(async q => {
  const cart = await loadCart(q, userId, true);
  assertOrderable(cart);
  const high = cart.total > config.highValueLimit;
  const c = await issueConfirmation(q, userId, cartHash(cart), 1);
  return { ...c, cart: cartView(cart), requires_second_confirmation: high,
    next_step: `Show this preview to the user and wait for an explicit yes before calling place_order.${high ? ` Orders above ₹${config.highValueLimit} are confirmed twice.` : ''}` };
});

export async function placeOrder(db: Db, userId: string, confirmationId: string) {
  const result = await db.tx(async q => {
    const cart = await loadCart(q, userId, true); // the cart lock makes double submits run one after the other
    const [conf] = await q.query<{ cart_hash: string; stage: number; used_at: Date | null; expired: boolean }>(
      'SELECT cart_hash,stage,used_at,expires_at <= now() AS expired FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE', [confirmationId, userId]);
    const again = 'Call preview_order again and ask the user to confirm.';
    if (!conf) throw new AppError('CONFIRMATION_INVALID', `Unknown confirmation id. ${again}`, 409);
    if (conf.used_at) throw new AppError('CONFIRMATION_USED', `This confirmation id was already used or replaced. ${again}`, 409);
    if (conf.expired) throw new AppError('CONFIRMATION_EXPIRED', `This confirmation id has expired. ${again}`, 409);
    if (conf.cart_hash !== cartHash(cart)) throw new AppError('CART_CHANGED', `The cart, prices or address changed after the preview. ${again}`, 409);
    assertOrderable(cart); // rules may have changed since the preview: closed restaurant, new allergy

    if (cart.total > config.highValueLimit && conf.stage === 1) {
      const c = await issueConfirmation(q, userId, conf.cart_hash, 2);
      return { status: 'SECOND_CONFIRMATION_REQUIRED' as const, order_id: null, total: cart.total, eta_minutes: null, confirmation_id: c.confirmation_id,
        message: `NOT placed yet. The total ₹${cart.total} is above ₹${config.highValueLimit}. Ask the user again, and only after a second yes call place_order with this new confirmation id.` };
    }
    await q.query('UPDATE confirmations SET used_at=now() WHERE id=$1', [confirmationId]);
    const orderId = newId('ord');
    const eta = cartEta(cart)!;
    await q.query(`INSERT INTO orders(id,user_id,confirmation_id,restaurant_id,restaurant_name,address,total,eta_minutes,status,next_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PLACED', now() + $9 * interval '1 second')`,
      [orderId, userId, confirmationId, cart.restaurant!.id, safeName(cart.restaurant!.name), cart.user.address, cart.total, eta, config.simStepSeconds]);
    const own = new Set(cart.items.map(i => i.dish.id)), dishes = new Map<string, { dish: Dish; quantity: number }>();
    for (const i of lines(cart)) dishes.set(i.dish.id, { dish: i.dish, quantity: (dishes.get(i.dish.id)?.quantity ?? 0) + i.quantity });
    for (const { dish, quantity } of dishes.values()) await q.query('INSERT INTO order_items(order_id,dish_id,name,unit_price,quantity,friends_only) VALUES($1,$2,$3,$4,$5,$6)', [orderId, dish.id, safeName(dish.name), dish.price, quantity, !own.has(dish.id)]);
    if (cart.group) await q.query('UPDATE group_orders SET order_id=$2, closed_at=now() WHERE id=$1', [cart.group.id, orderId]);
    await q.query(`INSERT INTO order_events(order_id,status) VALUES($1,'PLACED')`, [orderId]);
    await clearCart(q, userId);
    return { status: 'PLACED' as const, order_id: orderId, total: cart.total, eta_minutes: eta, confirmation_id: null, message: `Order placed with ${safeName(cart.restaurant!.name)}.` };
  });
  if (result.order_id) { emitTo(userId, { type: 'cart' }); onOrderPlaced(); }
  return result;
}

export async function trackOrder(db: Queryable, userId: string, orderId?: string) {
  const [o] = await db.query(`SELECT * FROM orders WHERE user_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY created_at DESC LIMIT 1`, [userId, orderId ?? null]);
  if (!o) throw new AppError('ORDER_NOT_FOUND', orderId ? `No order ${orderId}` : 'No orders yet', 404);
  const items = await db.query('SELECT dish_id,name,quantity,unit_price FROM order_items WHERE order_id=$1 ORDER BY dish_id', [o.id]);
  const events = await db.query<{ status: string; at: Date }>('SELECT status,at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id]);
  return { order_id: o.id as string, status: o.status as string, restaurant: o.restaurant_name as string, delivery_address: o.address as string, total: o.total as number,
    eta_minutes: o.eta_minutes as number, placed_at: new Date(o.created_at).toISOString(), can_cancel: ['PLACED', 'ACCEPTED'].includes(o.status), items,
    history: events.map(e => ({ status: e.status, at: new Date(e.at).toISOString() })) };
}

export async function cancelOrder(db: Db, userId: string, orderId: string) {
  // One conditional update: it cannot race the simulator into cancelling food that is already being cooked.
  const [row] = await db.query(`WITH u AS (UPDATE orders SET status='CANCELLED', next_at=NULL WHERE id=$1 AND user_id=$2 AND status IN ('PLACED','ACCEPTED') RETURNING id, restaurant_name),
    e AS (INSERT INTO order_events(order_id,status) SELECT id,'CANCELLED' FROM u) SELECT restaurant_name FROM u`, [orderId, userId]);
  if (!row) {
    const o = await trackOrder(db, userId, orderId);
    throw new AppError('CANNOT_CANCEL', `Order is ${o.status}; it can only be cancelled before the restaurant starts preparing it`, 409);
  }
  emitTo(userId, { type: 'order', order_id: orderId, status: 'CANCELLED', restaurant: row.restaurant_name });
  return trackOrder(db, userId, orderId);
}

/** Preference memory: what this user orders most, checked against today's profile and open status. */
export async function usualOrders(db: Queryable, userId: string) {
  const { user } = await loadCart(db, userId);
  const rows = await db.query<Dish & { times: number; restaurant_name: string; is_open: boolean; city: string }>(`
    SELECT d.*, h.times, r.name AS restaurant_name, r.is_open, r.city FROM (
      SELECT i.dish_id, count(*)::int AS times, max(o.created_at) AS last FROM order_items i JOIN orders o ON o.id=i.order_id
      WHERE o.user_id=$1 AND o.status<>'CANCELLED' AND NOT i.friends_only GROUP BY i.dish_id) h
    JOIN dishes d ON d.id=h.dish_id JOIN restaurants r ON r.id=d.restaurant_id ORDER BY h.times DESC, h.last DESC LIMIT 5`, [userId]);
  return { usuals: rows.map(d => ({ dish_id: d.id, name: safeName(d.name), restaurant_id: d.restaurant_id, restaurant: safeName(d.restaurant_name), price: d.price, times_ordered: d.times,
    available: d.is_open && d.city === user.city && !blockReasons(d, user).length })) };
}

// ---- Status simulator: state lives in the database, so a restart resumes where it left off. ----
let onOrderPlaced = () => {};

export async function advanceDueOrders(db: Db) {
  const due = await db.query<{ id: string; user_id: string; status: string; restaurant_name: string }>('SELECT id,user_id,status,restaurant_name FROM orders WHERE next_at <= now() LIMIT 200');
  for (const o of due) {
    const next = LIFECYCLE[LIFECYCLE.indexOf(o.status as any) + 1]!;
    const moved = await db.query(`WITH u AS (UPDATE orders SET status=$2::text, next_at=CASE WHEN $2::text='DELIVERED' THEN NULL ELSE now() + $4 * interval '1 second' END WHERE id=$1 AND status=$3 RETURNING id, status),
      e AS (INSERT INTO order_events(order_id,status) SELECT id,status FROM u) SELECT id FROM u`,
      [o.id, next, o.status, config.simStepSeconds]);
    if (!moved.length) continue; // cancelled meanwhile
    emitTo(o.user_id, { type: 'order', order_id: o.id, status: next, restaurant: o.restaurant_name });
  }
}

/** Sleeps until the next order is due, so an idle server never touches (or keeps awake) the database. */
export function startSimulator(db: Db) {
  let timer: NodeJS.Timeout | undefined, stopped = false;
  const run = async () => {
    try {
      await advanceDueOrders(db);
      const [r] = await db.query<{ ms: number | null }>('SELECT (EXTRACT(EPOCH FROM min(next_at) - now()) * 1000)::float8 AS ms FROM orders WHERE next_at IS NOT NULL');
      if (r?.ms != null) schedule(Math.max(250, r.ms));
    } catch (e) { console.error('simulator', (e as Error).message); schedule(5000); }
  };
  const schedule = (ms: number) => { if (stopped) return; clearTimeout(timer); timer = setTimeout(run, ms); };
  onOrderPlaced = () => schedule(250);
  void run();
  return () => { stopped = true; clearTimeout(timer); };
}
