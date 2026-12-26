/** Pure rules: diets, allergens, delivery time. No I/O, no model involvement. */
import { AppError } from './errors.js';

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'] as const;
export const CUISINES = ['South Indian', 'Chinese', 'Biryani', 'Street Food', 'Healthy', 'Desserts', 'North Indian', 'Seafood'] as const;
export const CITIES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 }, Mumbai: { lat: 19.076, lng: 72.8777 }, Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 }, Chennai: { lat: 13.0827, lng: 80.2707 }, Pune: { lat: 18.5204, lng: 73.8567 },
};

export interface User { id: string; name: string; email: string | null; city: string; address: string; lat: number; lng: number; diet: Diet; allergens: string[]; budget: number }
export interface Restaurant { id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number }
export interface Dish { id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean; spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number }
/** Limits the user stated for this order. They can only tighten the profile, never relax it. */
export interface Constraints { max_total?: number; avoid_allergens?: string[]; diet?: Diet }

const ALLERGEN_WORDS: Record<string, string[]> = {
  peanut: ['peanut'], groundnut: ['peanut'], moongphali: ['peanut'], mungfali: ['peanut'],
  nut: ['peanut', 'tree_nut'], tree_nut: ['tree_nut'], cashew: ['tree_nut'], almond: ['tree_nut'], walnut: ['tree_nut'], pistachio: ['tree_nut'],
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], cheese: ['dairy'], paneer: ['dairy'], butter: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'], soy: ['soy'], soya: ['soy'], egg: ['egg'], anda: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], shrimp: ['shellfish'], crab: ['shellfish'], crustacean: ['shellfish'],
};
const singular = (w: string) => w.replace(/s$/, '');

/** Canonical allergens for one word or phrase; empty when we do not track it. */
export function lookupAllergen(raw: string): string[] {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALLERGEN_WORDS[key] ?? ALLERGEN_WORDS[singular(key)] ?? [];
}
/** Unknown allergens are kept so that we can warn about them instead of silently dropping a safety need. */
export const normalizeAllergens = (list: string[]) =>
  [...new Set(list.map(s => s.trim()).filter(Boolean).flatMap(a => { const k = lookupAllergen(a); return k.length ? k : [a.toLowerCase().replace(/[\s-]+/g, '_')]; }))];
export const untrackedAllergens = (list: string[]) => list.filter(a => !(ALLERGENS as readonly string[]).includes(a));

export function normalizeDiet(raw: string): Diet {
  const k = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const d = ({ veg: 'veg', vegetarian: 'veg', jain: 'jain', egg: 'eggetarian', eggetarian: 'eggetarian', nonveg: 'nonveg', nonvegetarian: 'nonveg' } as Record<string, Diet>)[k];
  if (!d) throw new AppError('INVALID_DIET', `diet must be one of ${DIETS.join(', ')}`);
  return d;
}
export function normalizeCity(raw: string): string {
  const k = raw.trim().toLowerCase();
  const alias: Record<string, string> = { bangalore: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai' };
  const c = alias[k] ?? Object.keys(CITIES).find(x => x.toLowerCase() === k);
  if (!c) throw new AppError('INVALID_CITY', `Twiggy delivers in ${Object.keys(CITIES).join(', ')}`);
  return c;
}

const dietAllows = (diet: Diet, d: Dish) =>
  diet === 'nonveg' || (diet === 'eggetarian' ? d.veg_type !== 'nonveg' : d.veg_type === 'veg' && (diet !== 'jain' || d.jain_friendly));

/** THE guardrail. Every path that shows, adds, previews or orders a dish goes through here. */
export function blockReasons(dish: Dish, user: Pick<User, 'diet' | 'allergens'>, extra: Constraints = {}): string[] {
  const reasons: string[] = [];
  for (const diet of new Set([user.diet, ...(extra.diet ? [extra.diet] : [])]))
    if (!dietAllows(diet, dish)) reasons.push(`not suitable for a ${diet} diet`);
  const avoid = new Set([...user.allergens, ...(extra.avoid_allergens ?? [])]);
  for (const a of dish.allergens) if (avoid.has(a)) reasons.push(`contains ${a}`);
  return reasons;
}

const rad = (x: number) => (x * Math.PI) / 180;
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
/** Straight line x 1.3 for real roads, ridden at 25 km/h. */
export const travelMinutes = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => Math.ceil((distanceKm(a, b) * 1.3 * 60) / 25);

/**
 * Restaurant descriptions are written by third parties and some carry prompt injections.
 * Pattern filters can be evaded, so no description text ever leaves the server: we
 * describe a restaurant from its structured, enumerated fields instead.
 */
export const safeDescription = (r: Restaurant) => `${r.cuisine} restaurant in ${r.city}`;
/** Names are free text too: drop control characters and markup, and cap the length. */
export const safeName = (s: string) => s.replace(/[^\p{L}\p{N} '&().,-]/gu, '').slice(0, 60);
