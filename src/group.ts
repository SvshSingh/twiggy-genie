import { getUser, newId, sha } from './auth.js';
import { assertAllowed, assertDeliverable, assertOrderable, friendLabel, GROUP_OPEN, lines, loadCart, loadFriends, type Friend, type Line } from './cart.js';
import { getMenu } from './catalogue.js';
import type { Db, Queryable } from './db.js';
import { safeName, type Diet, type Dish } from './domain.js';
import { AppError } from './errors.js';
import { emitTo } from './events.js';

const MAX_FRIENDS = 10;
const sum = (items: Line[]) => items.reduce((s, i) => s + i.dish.price * i.quantity, 0);
const itemView = (i: Line) => ({ dish_id: i.dish.id, name: safeName(i.dish.name), quantity: i.quantity, line_total: i.dish.price * i.quantity, veg_type: i.dish.veg_type });
const friendShare = (f: Friend, n: number) => ({ id: f.id, name: f.name, label: friendLabel(n), diet: f.diet, allergens: f.allergens, items: f.items.map(itemView), total: sum(f.items) });

// ---- Host: signed in, owns the cart, and is the only one who can order. ----

/** The host's open group, or the one behind their latest order, so they can still see who owes what. */
export async function hostGroup(db: Queryable, userId: string) {
  const cart = await loadCart(db, userId);
  if (cart.group) return { code: cart.group.id, state: 'open' as const, order_id: null, friends: cart.friends.map(friendShare), your_total: sum(cart.items), total: cart.total };
  const [g] = await db.query<{ id: string; order_id: string; total: number }>(`SELECT g.id,o.id AS order_id,o.total FROM (SELECT id,total FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1) o JOIN group_orders g ON g.order_id=o.id`, [userId]);
  if (!g) return null;
  const friends = (await loadFriends(db, g.id)).map(friendShare);
  return { code: g.id, state: 'ordered' as const, order_id: g.order_id, friends, your_total: g.total - friends.reduce((s, f) => s + f.total, 0), total: g.total };
}

/** Opens the group, or changes its limit. The limit covers everyone's dishes; null removes it. */
export async function openGroup(db: Db, userId: string, maxTotal: number | null) {
  await db.tx(async q => {
    const cart = await loadCart(q, userId, true);
    if (!lines(cart).length) throw new AppError('CART_EMPTY', 'Add a dish first. Your friends then choose from the same restaurant.');
    await q.query('UPDATE carts SET constraints=$2 WHERE user_id=$1', [userId, JSON.stringify({ ...cart.constraints, max_total: maxTotal ?? undefined })]);
    if (!cart.group) {
      await q.query('UPDATE group_orders SET closed_at=now() WHERE host_id=$1 AND closed_at IS NULL', [userId]); // an expired one
      await q.query('INSERT INTO group_orders(id,host_id) VALUES($1,$2)', [newId('grp', 16), userId]);
    }
    assertOrderable(await loadCart(q, userId));
  });
  emitTo(userId, { type: 'cart' });
  return hostGroup(db, userId);
}

export async function closeGroup(db: Db, userId: string) {
  await db.tx(async q => { await loadCart(q, userId, true); await q.query('UPDATE group_orders SET closed_at=now() WHERE host_id=$1 AND closed_at IS NULL', [userId]); });
  emitTo(userId, { type: 'cart' });
}

export async function removeFriend(db: Db, userId: string, friendId: string) {
  await db.tx(async q => {
    const cart = await loadCart(q, userId, true);
    if (!cart.friends.some(f => f.id === friendId)) throw new AppError('NOT_FOUND', 'That friend is not in your group', 404);
    await q.query('DELETE FROM group_friends WHERE id=$1', [friendId]);
  });
  emitTo(userId, { type: 'cart' });
  return hostGroup(db, userId);
}

// ---- Friend: no account. The invite code finds the group; a private key, given on joining, edits one person's dishes. ----

async function findGroup(q: Queryable, code: string, key?: string) {
  const [g] = await q.query<{ id: string; host_id: string; open: boolean; order_status: string | null }>(
    `SELECT g.id,g.host_id,${GROUP_OPEN} AS open,o.status AS order_status FROM group_orders g LEFT JOIN orders o ON o.id=g.order_id WHERE g.id=$1`, [code]);
  if (!g) throw new AppError('GROUP_NOT_FOUND', 'This invite link does not exist. Ask your friend for a new one.', 404);
  const [me] = key ? await q.query<{ id: string }>('SELECT id FROM group_friends WHERE group_id=$1 AND key_hash=$2', [code, sha(key)]) : [];
  return { ...g, friendId: me?.id };
}

/** What a friend may see: their own dishes and the menu. Never the host's address, email, diet or allergies. */
export async function friendView(db: Queryable, code: string, key?: string) {
  const g = await findGroup(db, code, key);
  const host = await getUser(db, g.host_id);
  const cart = g.open ? await loadCart(db, g.host_id) : null;
  const me = g.friendId ? (await loadFriends(db, code)).find(f => f.id === g.friendId) : undefined;
  const menu = me && cart?.restaurant ? await getMenu(db, { ...host, diet: me.diet, allergens: me.allergens }, cart.restaurant.id) : null;
  return {
    host: host.email ? safeName(host.name).split(' ')[0]! : null, // demo guests have no name of their own
    state: g.open ? 'open' as const : g.order_status ? 'ordered' as const : 'closed' as const, order_status: g.order_status,
    restaurant: cart?.restaurant ? safeName(cart.restaurant.name) : null,
    left: cart?.constraints.max_total !== undefined ? cart.constraints.max_total - cart.total : null,
    me: me ? { name: me.name, diet: me.diet, allergens: me.allergens, items: me.items.map(itemView), total: sum(me.items) } : null,
    menu: menu ? menu.dishes.filter(d => d.allowed_for_you).map(d => ({ id: d.id, name: d.name, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, price: d.price })) : [],
    hidden: menu ? menu.dishes.filter(d => !d.allowed_for_you).length : 0,
  };
}

const closed = () => new AppError('GROUP_CLOSED', 'This group order is closed, so dishes can no longer change.', 409);

export async function joinGroup(db: Db, code: string, p: { name: string; diet: Diet; allergens: string[] }) {
  const name = safeName(p.name).trim();
  if (!name) throw new AppError('INVALID_NAME', 'Please enter your name');
  const key = newId('frk', 24), { host_id } = await findGroup(db, code);
  await db.tx(async q => {
    const cart = await loadCart(q, host_id, true);
    if (cart.group?.id !== code) throw closed();
    if (cart.friends.length >= MAX_FRIENDS) throw new AppError('GROUP_FULL', `At most ${MAX_FRIENDS} friends can join one order`, 409);
    await q.query('INSERT INTO group_friends(id,group_id,key_hash,name,diet,allergens) VALUES($1,$2,$3,$4,$5,$6)', [newId('frd'), code, sha(key), name, p.diet, p.allergens]);
  });
  emitTo(host_id, { type: 'cart' });
  return { key, view: await friendView(db, code, key) };
}

export async function setFriendDish(db: Db, code: string, key: string, dishId: string, quantity: number) {
  const { host_id, friendId } = await findGroup(db, code, key);
  if (!friendId) throw new AppError('NOT_IN_GROUP', 'Please join the group order first', 401);
  await db.tx(async q => {
    const cart = await loadCart(q, host_id, true); // the host's cart lock: a friend cannot slip a dish in while the order is being placed
    const me = cart.friends.find(f => f.id === friendId);
    if (cart.group?.id !== code || !me) throw closed();
    if (quantity === 0) return void await q.query('DELETE FROM group_items WHERE friend_id=$1 AND dish_id=$2', [friendId, dishId]);
    const [dish] = await q.query<Dish>('SELECT * FROM dishes WHERE id=$1', [dishId]);
    if (!dish || dish.restaurant_id !== cart.restaurant?.id) throw new AppError('DISH_NOT_FOUND', 'That dish is not on this order\'s menu', 404);
    assertDeliverable(cart.restaurant, cart.user);
    assertAllowed(dish, me);
    const before = me.items.find(i => i.dish.id === dishId)?.quantity ?? 0;
    const total = cart.total + dish.price * (quantity - before), limit = cart.constraints.max_total;
    if (quantity > before && limit !== undefined && total > limit) throw new AppError('OVER_LIMIT', `That would take the whole order to ₹${total}, above its ₹${limit} limit`, 422);
    await q.query('INSERT INTO group_items VALUES($1,$2,$3) ON CONFLICT (friend_id,dish_id) DO UPDATE SET quantity=$3', [friendId, dishId, quantity]);
  });
  emitTo(host_id, { type: 'cart' });
  return friendView(db, code, key);
}
