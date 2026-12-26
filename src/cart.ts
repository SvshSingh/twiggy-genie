import { createHash } from 'node:crypto';
import { getUser } from './auth.js';
import type { Db, Queryable } from './db.js';
import { blockReasons, normalizeAllergens, safeName, travelMinutes, untrackedAllergens, type Constraints, type Dish, type Restaurant, type User } from './domain.js';
import { AppError } from './errors.js';
import { emitTo } from './events.js';

export interface CartState { user: User; restaurant: Restaurant | null; items: { dish: Dish; quantity: number }[]; constraints: Constraints; total: number }

/** Reads the cart; with lock=true also serialises every writer for this user until the transaction ends. */
export async function loadCart(q: Queryable, userId: string, lock = false): Promise<CartState> {
  const [c] = await q.query<{ restaurant_id: string | null; constraints: Constraints }>(`SELECT restaurant_id,constraints FROM carts WHERE user_id=$1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
  if (!c) throw new AppError('NOT_FOUND', 'Cart not found', 404);
  const user = await getUser(q, userId);
  const [restaurant] = c.restaurant_id ? await q.query<Restaurant>('SELECT * FROM restaurants WHERE id=$1', [c.restaurant_id]) : [];
  const rows = await q.query<Dish & { quantity: number }>('SELECT d.*, i.quantity FROM cart_items i JOIN dishes d ON d.id=i.dish_id WHERE i.user_id=$1 ORDER BY d.id', [userId]);
  const items = rows.map(({ quantity, ...dish }) => ({ dish, quantity }));
  return { user, restaurant: restaurant ?? null, items, constraints: c.constraints, total: items.reduce((s, i) => s + i.dish.price * i.quantity, 0) };
}

export const cartEta = (c: CartState) => c.restaurant && c.items.length ? Math.max(...c.items.map(i => i.dish.prep_minutes)) + travelMinutes(c.restaurant, c.user) : null;

export function cartView(c: CartState) {
  const warnings: string[] = [];
  if (c.total > c.user.budget) warnings.push(`Total ₹${c.total} is above your usual budget of ₹${c.user.budget}.`);
  const untracked = untrackedAllergens([...c.user.allergens, ...(c.constraints.avoid_allergens ?? [])]);
  if (untracked.length) warnings.push(`Menus do not list ${untracked.join(', ')}, so Twiggy cannot check for it. Ask the restaurant directly.`);
  return {
    restaurant: c.restaurant ? { id: c.restaurant.id, name: safeName(c.restaurant.name), is_open: c.restaurant.is_open } : null,
    items: c.items.map(i => ({ dish_id: i.dish.id, name: safeName(i.dish.name), quantity: i.quantity, unit_price: i.dish.price, line_total: i.dish.price * i.quantity, veg_type: i.dish.veg_type, spice_level: i.dish.spice_level, allergens: i.dish.allergens })),
    total: c.total, currency: 'INR', eta_minutes: cartEta(c), delivery_address: c.user.address,
    limits: { max_total: c.constraints.max_total ?? null, avoid_allergens: c.constraints.avoid_allergens ?? [], diet: c.constraints.diet ?? null },
    warnings,
  };
}

/** Throws unless every rule holds for the cart as it stands right now. */
export function assertOrderable(c: CartState) {
  if (!c.restaurant || !c.items.length) throw new AppError('CART_EMPTY', 'The cart is empty');
  assertDeliverable(c.restaurant, c.user);
  for (const i of c.items) assertAllowed(i.dish, c.user, c.constraints);
  assertWithinLimit(c.total, c.constraints);
}
function assertDeliverable(r: Restaurant, user: User) {
  if (!r.is_open) throw new AppError('RESTAURANT_CLOSED', `${safeName(r.name)} is closed and cannot take orders`, 409);
  if (r.city !== user.city) throw new AppError('OUT_OF_AREA', `${safeName(r.name)} is in ${r.city} and does not deliver to ${user.city}`, 409);
}
function assertAllowed(d: Dish, user: User, k: Constraints) {
  const reasons = blockReasons(d, user, k);
  if (reasons.length) throw new AppError('DISH_BLOCKED', `${safeName(d.name)} was blocked: ${reasons.join('; ')}. This cannot be overridden; suggest a different dish.`, 422, { dish_id: d.id, reasons });
}
function assertWithinLimit(total: number, k: Constraints) {
  if (k.max_total !== undefined && total > k.max_total)
    throw new AppError('OVER_LIMIT', `That makes the total ₹${total}, above the ₹${k.max_total} limit the user set for this order`, 422, { total, max_total: k.max_total });
}

export interface AddInput { dish_id: string; quantity?: number; replace_cart?: boolean; max_total?: number; avoid_allergens?: string[]; diet?: User['diet'] }

export async function addToCart(db: Db, userId: string, a: AddInput) {
  const view = await db.tx(async q => {
    let cart = await loadCart(q, userId, true);
    const [dish] = await q.query<Dish>('SELECT * FROM dishes WHERE id=$1', [a.dish_id.trim().toUpperCase()]);
    if (!dish) throw new AppError('DISH_NOT_FOUND', `No dish with id ${a.dish_id}`, 404);
    const [restaurant] = await q.query<Restaurant>('SELECT * FROM restaurants WHERE id=$1', [dish.restaurant_id]);
    const old = cart.constraints;
    const constraints: Constraints = {
      max_total: a.max_total ?? old.max_total,
      avoid_allergens: normalizeAllergens([...(old.avoid_allergens ?? []), ...(a.avoid_allergens ?? [])]),
      diet: a.diet ?? old.diet,
    };
    assertDeliverable(restaurant!, cart.user);
    assertAllowed(dish, cart.user, constraints);
    if (cart.items.length && cart.restaurant!.id !== dish.restaurant_id) {
      if (!a.replace_cart) throw new AppError('DIFFERENT_RESTAURANT', `The cart holds items from ${safeName(cart.restaurant!.name)}. One order is from one restaurant. Ask the user, then retry with replace_cart=true to start over.`, 409);
      await q.query('DELETE FROM cart_items WHERE user_id=$1', [userId]);
    }
    const quantity = (cart.items.find(i => i.dish.id === dish.id)?.quantity ?? 0) + (a.quantity ?? 1);
    if (quantity > 50) throw new AppError('TOO_MANY', 'At most 50 of one dish per order');
    await q.query(`INSERT INTO cart_items VALUES($1,$2,$3) ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=$3`, [userId, dish.id, quantity]);
    await q.query('UPDATE carts SET restaurant_id=$2, constraints=$3 WHERE user_id=$1', [userId, dish.restaurant_id, JSON.stringify(constraints)]);
    cart = await loadCart(q, userId);
    assertOrderable(cart); // a throw rolls the whole change back
    return cartView(cart);
  });
  emitTo(userId, { type: 'cart' });
  return view;
}

export async function setQuantity(db: Db, userId: string, dishId: string, quantity: number, maxTotal?: number) {
  const view = await db.tx(async q => {
    const id = dishId.trim().toUpperCase();
    const before = await loadCart(q, userId, true);
    const current = before.items.find(i => i.dish.id === id);
    if (!current) throw new AppError('NOT_IN_CART', `${dishId} is not in the cart`, 404);
    if (maxTotal !== undefined) await q.query('UPDATE carts SET constraints=$2 WHERE user_id=$1', [userId, JSON.stringify({ ...before.constraints, max_total: maxTotal })]);
    if (quantity === 0) await q.query('DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2', [userId, id]);
    else await q.query('UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2', [userId, id, quantity]);
    let cart = await loadCart(q, userId);
    if (!cart.items.length) { await clearCart(q, userId); cart = await loadCart(q, userId); }
    else if (quantity > current.quantity) assertOrderable(cart); // reductions are always allowed
    return cartView(cart);
  });
  emitTo(userId, { type: 'cart' });
  return view;
}

export async function clearCart(q: Queryable, userId: string) {
  await q.query('DELETE FROM cart_items WHERE user_id=$1', [userId]);
  await q.query(`UPDATE carts SET restaurant_id=NULL, constraints='{}' WHERE user_id=$1`, [userId]);
}

/** Fingerprint of everything the user agrees to: dishes, quantities, prices, address, limits. */
export const cartHash = (c: CartState) => createHash('sha256').update(JSON.stringify([
  c.restaurant?.id, c.items.map(i => [i.dish.id, i.quantity, i.dish.price]), c.user.address, c.user.lat, c.user.lng, c.constraints.max_total ?? null,
])).digest('hex');
