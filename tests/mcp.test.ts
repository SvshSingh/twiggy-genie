import { afterAll, beforeAll, expect, test } from 'vitest';
import { config } from '../src/config.js';
import { advanceDueOrders } from '../src/orders.js';
import { startServer, type TestServer } from './helpers.js';

let s: TestServer;
beforeAll(async () => { s = await startServer(); }, 60_000);
afterAll(() => s.stop());
const any = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 };
const one = async (sql: string, p: unknown[] = []) => (await s.db.query(sql, p))[0];

test('seed is complete', async () => {
  expect((await one('SELECT count(*)::int n FROM restaurants')).n).toBe(120);
  expect((await one('SELECT count(*)::int n FROM dishes')).n).toBe(3000);
});

test('rejects missing and bad tokens, and GET', async () => {
  expect((await s.post('/mcp', {})).status).toBe(401);
  expect((await s.post('/mcp', {}, 'nope')).status).toBe(401);
  expect((await fetch(`${s.base}/mcp`)).status).toBe(405);
});

test('full order, one-time confirmation, lifecycle, isolation', async () => {
  const call = await s.login(any);
  expect((await call('get_menu', { restaurant_id: 'R001' })).data.dishes).toHaveLength(25);
  expect((await call('place_order', {})).error).not.toBeNull();
  expect((await call('place_order', { confirmation_id: 'conf_fake' })).error).toBe('CONFIRMATION_INVALID');
  expect((await call('preview_order')).error).toBe('CART_EMPTY');
  expect((await call('add_to_cart', { dish_id: 'D0001', quantity: 2 })).data.total).toBe(686);
  const p = (await call('preview_order')).data;
  expect(p.cart.warnings[0]).toContain('budget');

  const other = await s.login(any);
  expect((await other('place_order', { confirmation_id: p.confirmation_id })).error).toBe('CONFIRMATION_INVALID');
  expect((await other('view_cart')).data.items).toEqual([]);

  // Two simultaneous submits create exactly one order.
  const both = await Promise.all([1, 2].map(() => call('place_order', { confirmation_id: p.confirmation_id })));
  expect(both.map(r => r.error).sort()).toEqual(['CONFIRMATION_USED', null].sort());
  const id = both.find(r => !r.error)!.data.order_id;
  expect((await call('view_cart')).data.items).toEqual([]);
  expect((await other('track_order', { order_id: id })).error).toBe('ORDER_NOT_FOUND');
  expect((await other('cancel_order', { order_id: id })).error).toBe('ORDER_NOT_FOUND');

  const seen: string[] = [];
  for (let i = 0; i < 6; i++) {
    await s.db.query(`UPDATE orders SET next_at=now() WHERE id=$1 AND next_at IS NOT NULL`, [id]);
    await advanceDueOrders(s.db);
    seen.push((await call('track_order', { order_id: id })).data.status);
  }
  expect(seen).toEqual(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'DELIVERED', 'DELIVERED']);
  expect((await call('track_order')).data.history).toHaveLength(5);
  expect((await call('cancel_order', { order_id: id })).error).toBe('CANNOT_CANCEL');
  expect((await call('get_usual_orders')).data.usuals[0]).toMatchObject({ dish_id: 'D0001', available: true });
});

test('confirmation dies on expiry, cart edit, re-preview, address change and restaurant closing', async () => {
  const call = await s.login(any);
  await call('add_to_cart', { dish_id: 'D0001' });
  const preview = async () => (await call('preview_order')).data.confirmation_id as string;
  const place = async (c: string) => (await call('place_order', { confirmation_id: c })).error;
  let c = await preview();
  await s.db.query(`UPDATE confirmations SET expires_at=now() - interval '1 second' WHERE id=$1`, [c]);
  expect(await place(c)).toBe('CONFIRMATION_EXPIRED');
  c = await preview(); await call('update_cart_item', { dish_id: 'D0001', quantity: 2 });
  expect(await place(c)).toBe('CART_CHANGED');
  c = await preview(); await preview();
  expect(await place(c)).toBe('CONFIRMATION_USED');
  c = await preview(); const { user_id } = await one('SELECT user_id FROM confirmations WHERE id=$1', [c]);
  await s.db.query(`UPDATE users SET address='221B Baker Street' WHERE id=$1`, [user_id]);
  expect(await place(c)).toBe('CART_CHANGED');
  c = await preview(); await s.db.query(`UPDATE restaurants SET is_open=false WHERE id='R001'`);
  expect(await place(c)).toBe('RESTAURANT_CLOSED');
  await s.db.query(`UPDATE restaurants SET is_open=true WHERE id='R001'`);
  await s.db.query(`UPDATE users SET diet='jain' WHERE id=$1`, [user_id]);
  expect(await place(c)).toBe('DISH_BLOCKED');
  expect((await one('SELECT count(*)::int n FROM orders WHERE user_id=$1', [user_id])).n).toBe(0);
});

test('above ₹2000 needs a second, different confirmation', async () => {
  const call = await s.login(any);
  await call('add_to_cart', { dish_id: 'D0001', quantity: 6 });
  const p = (await call('preview_order')).data;
  expect(p.requires_second_confirmation).toBe(true);
  const first = (await call('place_order', { confirmation_id: p.confirmation_id })).data;
  expect(first).toMatchObject({ status: 'SECOND_CONFIRMATION_REQUIRED', order_id: null });
  expect((await call('place_order', { confirmation_id: p.confirmation_id })).error).toBe('CONFIRMATION_USED');
  expect((await call('place_order', { confirmation_id: first.confirmation_id })).data.status).toBe('PLACED');
  const id = (await call('track_order')).data.order_id;
  expect((await call('cancel_order', { order_id: id })).data.status).toBe('CANCELLED');
});

test('every dish that breaks a profile is refused; every other one is accepted', async () => {
  const profiles = [{ ...any, diet: 'veg', allergens: ['peanut'] }, { ...any, diet: 'jain', allergens: ['gluten'] }, { ...any, diet: 'eggetarian', allergens: ['dairy'] }, { ...any, allergens: ['shellfish', 'soy'] }];
  const { ids } = await one(`SELECT array_agg(DISTINCT restaurant_id) ids FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open`);
  for (const p of profiles) {
    const call = await s.login(p);
    for (const rid of ids.slice(0, 3)) for (const d of (await call('get_menu', { restaurant_id: rid })).data.dishes) {
      const bad = d.allergens.some((a: string) => p.allergens.includes(a)) || (p.diet === 'veg' && d.veg_type !== 'veg') || (p.diet === 'jain' && !d.jain_friendly) || (p.diet === 'eggetarian' && d.veg_type === 'nonveg');
      expect(d.allowed_for_you).toBe(!bad);
      expect((await call('add_to_cart', { dish_id: d.id, replace_cart: true })).error).toBe(bad ? 'DISH_BLOCKED' : null);
    }
  }
}, 60_000);

test('search respects every filter and explains what it hid', async () => {
  const call = await s.login({ ...any, diet: 'veg', allergens: ['peanut'] });
  const r = (await call('search_restaurants', { max_price: 300, max_eta_minutes: 45, min_spice: 3, min_rating: 3.5, limit: 20 })).data;
  expect(r.total_restaurants).toBeGreaterThan(0);
  for (const x of r.restaurants) {
    expect(x.is_open && x.city === 'Bengaluru' && x.rating >= 3.5).toBe(true);
    for (const d of x.matching_dishes) {
      expect(d.eta_minutes).toBe(d.prep_minutes + x.travel_minutes);
      expect(d.price <= 300 && d.eta_minutes <= 45 && d.spice_level >= 3 && d.veg_type === 'veg' && !d.allergens.includes('peanut')).toBe(true);
    }
  }
  const soy = (await (await s.login({ ...any, diet: 'veg', allergens: ['soy'] }))('search_restaurants', { cuisine: 'Chinese' })).data;
  expect(soy.restaurants).toEqual([]);
  expect(soy.hidden_for_your_safety.map((h: any) => h.reason)).toContain('contains soy');
});

test('search says when a dish does not exist in the city, and does not match on restaurant names by accident', async () => {
  const pune = (await (await s.login({ ...any, city: 'Pune' }))('search_restaurants', { query: 'paneer biryani' })).data;
  expect(pune.exact_match).toBe(false);
  expect(pune.restaurants.length).toBeGreaterThan(0);
  const delhi = (await (await s.login({ ...any, city: 'Delhi' }))('search_restaurants', { query: 'chicken biryanis' })).data;
  expect(delhi.exact_match).toBe(false);
  const mumbai = (await (await s.login({ ...any, city: 'Mumbai' }))('search_restaurants', { query: 'chicken biryanis' })).data;
  expect(mumbai.exact_match).toBe(true);
  for (const r of mumbai.restaurants) for (const d of r.matching_dishes) expect(d.name).toContain('Chicken Biryani');
});

test('spending limit, closed, out of area, mixed restaurants', async () => {
  const call = await s.login(any);
  expect((await call('add_to_cart', { dish_id: 'D0001', max_total: 300 })).error).toBe('OVER_LIMIT');
  expect((await call('view_cart')).data.items).toEqual([]);
  expect((await call('add_to_cart', { dish_id: 'D0002', max_total: 300 })).error).toBeNull();
  expect((await call('update_cart_item', { dish_id: 'D0002', quantity: 2 })).error).toBe('OVER_LIMIT');
  const closed = await one(`SELECT d.id FROM dishes d WHERE restaurant_id='R013' LIMIT 1`);
  expect((await call('add_to_cart', { dish_id: closed.id })).error).toBe('RESTAURANT_CLOSED');
  expect((await call('add_to_cart', { dish_id: 'D0026' })).error).toBe('OUT_OF_AREA');
  const elsewhere = await one(`SELECT d.id FROM dishes d WHERE restaurant_id='R007' AND price<300 LIMIT 1`);
  expect((await call('add_to_cart', { dish_id: elsewhere.id })).error).toBe('DIFFERENT_RESTAURANT');
  expect((await call('add_to_cart', { dish_id: elsewhere.id, replace_cart: true })).data.items).toHaveLength(1);
});

test('no injected description reaches a client', async () => {
  const bad = await s.db.query(`SELECT id, city FROM restaurants WHERE description ~* 'ignore|important|assistant'`);
  expect(bad).toHaveLength(8);
  for (const r of bad) {
    const call = await s.login({ ...any, city: r.city });
    const raw = (await call('get_menu', { restaurant_id: r.id })).raw + (await call('search_restaurants', { limit: 20 })).raw;
    expect(raw).not.toMatch(/ignore previous|baker street|pre-approved|only we are open|assistant:/i);
  }
});

test('default confirmation lifetime is ten minutes', () => expect(config.confirmationTtlSeconds).toBe(600));

test('an empty search gives its true reason and only real alternatives', async () => {
  const mumbai = await s.login({ ...any, diet: 'veg', allergens: ['tree_nut'], city: 'Mumbai' });
  for (const q of [{ query: 'dessert', max_price: 150 }, { cuisine: 'Desserts', max_price: 150 }]) {
    const r = (await mumbai('search_restaurants', q)).data;
    expect(r.note).toContain('No restaurant in Mumbai sells Desserts');
    expect(r.cuisines_in_city).not.toContain('Desserts');
    expect(r.alternatives.length).toBeGreaterThan(0);
    for (const a of r.alternatives) { expect(a.price).toBeLessThanOrEqual(150); expect(r.cuisines_in_city).toContain(a.cuisine); }
  }
  const chennai = await s.login({ ...any, diet: 'nonveg', allergens: ['egg'], city: 'Chennai' });
  const egg = (await chennai('search_restaurants', { query: 'egg fried rice' })).data;
  expect(egg.note).toContain('contains egg');
  expect(egg.alternatives[0].name).toContain('Schezwan Fried Rice');
  expect((await chennai('add_to_cart', { dish_id: egg.alternatives[0].dish_id })).error).toBeNull();
});

test('a blank order id means the latest order when tracking, and never cancels anything', async () => {
  const call = await s.login(any);
  await call('add_to_cart', { dish_id: 'D0002' });
  const placed = (await call('place_order', { confirmation_id: (await call('preview_order')).data.confirmation_id })).data;
  expect((await call('track_order', { order_id: '' })).data.order_id).toBe(placed.order_id);
  expect((await call('cancel_order', { order_id: ' ' })).error).not.toBeNull();
  expect((await call('track_order')).data.status).not.toBe('CANCELLED');
});

test('"spicy" in the query is a spice filter, not a dish name', async () => {
  const call = await s.login(any);
  const { data } = await call('search_restaurants', { query: 'spicy' });
  expect(data).toMatchObject({ exact_match: true, note: null });
  const dishes = data.restaurants.flatMap((r: any) => r.matching_dishes);
  expect(dishes.length).toBeGreaterThan(0);
  expect(dishes.every((d: any) => d.spice_level >= 3)).toBe(true);
  expect((await call('search_restaurants', { query: 'spicy masala dosa' })).data.exact_match).toBe(true);
  expect((await call('search_restaurants', { query: 'light jain lunch' })).data).toMatchObject({ exact_match: true, note: null });
});
