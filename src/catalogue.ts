import type { Queryable } from './db.js';
import { blockReasons, CUISINES, safeDescription, safeName, travelMinutes, type Constraints, type Dish, type Restaurant, type User } from './domain.js';
import { AppError } from './errors.js';

export interface SearchInput {
  query?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number; max_eta_minutes?: number;
  min_spice?: number; max_spice?: number; sort?: 'relevance' | 'rating' | 'price' | 'eta'; limit?: number; include_closed?: boolean;
  exclude_allergens?: string[]; diet?: User['diet'];
}

const STOP = new Set(['a', 'an', 'the', 'some', 'something', 'food', 'dish', 'dishes', 'for', 'with', 'and', 'of', 'please', 'from', 'restaurant', 'me', 'i', 'want', 'order', 'get',
  'spicy', 'cheap', 'tasty', 'quick', 'light', 'jain', 'nice', 'good', 'best', 'breakfast', 'lunch', 'dinner', 'snack', 'meal']); // no dish or restaurant is named with these
const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(w => (w.length > 3 ? w.replace(/s$/, '') : w));

export const restaurantView = (r: Restaurant, user: User) => ({
  id: r.id, name: safeName(r.name), city: r.city, cuisine: r.cuisine, description: safeDescription(r),
  rating: r.rating, is_open: r.is_open, open_hours: r.open_hours, price_band: r.price_band,
  delivers_to_you: r.city === user.city, travel_minutes: r.city === user.city ? travelMinutes(r, user) : null,
});
export const dishView = (d: Dish, r: Restaurant, user: User) => ({
  id: d.id, name: safeName(d.name), veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
  allergens: d.allergens, price: d.price, prep_minutes: d.prep_minutes, rating: d.rating,
  eta_minutes: r.city === user.city ? d.prep_minutes + travelMinutes(r, user) : null,
});

export async function searchRestaurants(db: Queryable, user: User, f: SearchInput) {
  const restaurants = await db.query<Restaurant>('SELECT * FROM restaurants WHERE city=$1', [user.city]);
  const dishes = await db.query<Dish>('SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1', [user.city]);
  const byId = new Map(restaurants.map(r => [r.id, r]));
  const terms = words(f.query ?? '').filter(w => !STOP.has(w));
  if (/\bspicy\b/i.test(f.query ?? '') && !/\b(less|not|non|mild)\b/i.test(f.query!) && f.min_spice === undefined && f.max_spice === undefined) f = { ...f, min_spice: 3 };
  const extra: Constraints = { avoid_allergens: f.exclude_allergens, diet: f.diet };
  const blocked: Record<string, number> = {};
  let closedMatches = 0, overLimits = 0;

  // A dish matches when its own name/cuisine, or its restaurant's name, contains every word. The two are
  // not mixed: a kathi roll sold by "Biryani Hub" is not a chicken biryani. When nothing in the city
  // matches, fall back to the dishes sharing the most words and say so through exact_match=false.
  const overlap = (text: string) => { const w = new Set(words(text)); return terms.filter(t => w.has(t)).length; };
  const matched = new Map(dishes.map(d => { const r = byId.get(d.restaurant_id)!; return [d.id, Math.max(overlap(`${d.name} ${r.cuisine}`), overlap(r.name))]; }));
  const best = Math.max(0, ...matched.values());

  const hits: { d: Dish; r: Restaurant; eta: number }[] = [];
  for (const d of dishes) {
    const r = byId.get(d.restaurant_id)!;
    if (terms.length && (best === 0 || matched.get(d.id) !== best)) continue;
    if (f.cuisine && r.cuisine.toLowerCase() !== f.cuisine.toLowerCase()) continue;
    if (f.veg_only && d.veg_type !== 'veg') continue;
    const reasons = blockReasons(d, user, extra);
    if (reasons.length) { for (const x of reasons) blocked[x] = (blocked[x] ?? 0) + 1; continue; }
    const eta = d.prep_minutes + travelMinutes(r, user);
    if ((f.max_price !== undefined && d.price > f.max_price) || (f.min_rating !== undefined && r.rating < f.min_rating)
      || (f.max_eta_minutes !== undefined && eta > f.max_eta_minutes)
      || (f.min_spice !== undefined && d.spice_level < f.min_spice) || (f.max_spice !== undefined && d.spice_level > f.max_spice)) { overLimits++; continue; }
    if (!r.is_open) { closedMatches++; if (!f.include_closed) continue; }
    hits.push({ d, r, eta });
  }

  const score = (h: (typeof hits)[number]) =>
    f.sort === 'price' ? -h.d.price : f.sort === 'eta' ? -h.eta : f.sort === 'rating' ? h.r.rating * 10 + h.d.rating
      : h.d.rating + h.r.rating - h.eta / 30; // relevance: good food that arrives soon
  hits.sort((a, b) => Number(b.r.is_open) - Number(a.r.is_open) || score(b) - score(a) || a.d.id.localeCompare(b.d.id));

  const groups = new Map<string, typeof hits>();
  for (const h of hits) groups.set(h.r.id, [...(groups.get(h.r.id) ?? []), h]);
  const limit = f.limit ?? 5;

  // An empty or inexact result must carry its reason, otherwise the model invents one ("nothing is open").
  const inCity = [...new Set(restaurants.map(r => r.cuisine))].sort();
  const asked = f.cuisine ?? CUISINES.find(c => words(c).every(w => terms.includes(w)));
  const count = (n: number) => `${n} matching dish${n === 1 ? '' : 'es'}`;
  let note: string | null = null;
  if (asked && !inCity.includes(asked)) note = `No restaurant in ${user.city} sells ${asked}.`;
  else if (terms.length && best < terms.length) note = `"${f.query}" is not sold in ${user.city}.${hits.length ? ' These are only similar dishes.' : ''}`;
  else if (!hits.length) note = [
    ...Object.entries(blocked).map(([reason, n]) => `${count(n)} left out: ${reason}`),
    ...(overLimits ? [`${count(overLimits)} left out by the price, rating, time or spice filters`] : []),
    ...(closedMatches ? [`${count(closedMatches)} only at restaurants that are closed now`] : []),
  ].join('; ') || 'Nothing matches this combination of filters.';

  // With no result, name real dishes this user can order, so that alternatives are never made up.
  const seen = new Set<string>();
  const alternatives = hits.length ? [] : dishes
    .map(d => ({ d, r: byId.get(d.restaurant_id)! })).map(x => ({ ...x, eta: x.d.prep_minutes + travelMinutes(x.r, user) }))
    .filter(({ d, r, eta }) => r.is_open && !blockReasons(d, user, extra).length && d.price <= (f.max_price ?? Infinity) && eta <= (f.max_eta_minutes ?? Infinity) && !(f.veg_only && d.veg_type !== 'veg'))
    .sort((a, b) => matched.get(b.d.id)! - matched.get(a.d.id)! || Number(b.r.cuisine === asked) - Number(a.r.cuisine === asked) || score(b) - score(a) || a.d.id.localeCompare(b.d.id))
    .filter(({ d }) => { const k = d.name.replace(/ \(.*/, ''); return !seen.has(k) && seen.add(k); })
    .slice(0, 4).map(({ d, r, eta }) => ({ dish_id: d.id, name: safeName(d.name), restaurant: safeName(r.name), cuisine: r.cuisine, price: d.price, eta_minutes: eta }));

  return {
    city: user.city,
    total_restaurants: groups.size,
    restaurants: [...groups.values()].slice(0, limit).map(g => ({ ...restaurantView(g[0]!.r, user), matching_dishes: g.slice(0, 5).map(h => dishView(h.d, h.r, user)) })),
    hidden_for_your_safety: Object.entries(blocked).map(([reason, dishes]) => ({ reason, dishes })),
    exact_match: best === terms.length,
    outside_filters: overLimits,
    closed_matches: closedMatches,
    note, alternatives, cuisines_in_city: inCity,
  };
}

export async function getMenu(db: Queryable, user: User, restaurantId: string) {
  const [r] = await db.query<Restaurant>('SELECT * FROM restaurants WHERE id=$1', [restaurantId.trim().toUpperCase()]);
  if (!r) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id ${restaurantId}`, 404);
  const dishes = await db.query<Dish>('SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id', [r.id]);
  return {
    restaurant: restaurantView(r, user),
    dishes: dishes.map(d => { const blocked_reasons = blockReasons(d, user); return { ...dishView(d, r, user), allowed_for_you: !blocked_reasons.length, blocked_reasons }; })
      .sort((a, b) => Number(b.allowed_for_you) - Number(a.allowed_for_you)),
  };
}
