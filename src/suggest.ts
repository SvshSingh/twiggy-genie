import { searchRestaurants, type SearchInput } from './catalogue.js';
import type { Queryable } from './db.js';
import type { User } from './domain.js';
import { usualOrders } from './orders.js';

type Idea = SearchInput & { text: string };
const MORNING: Idea[] = [
  { text: 'A light South Indian breakfast', cuisine: 'South Indian' }, { text: 'Kuch garam nashta, 200 ke andar', cuisine: 'Street Food', max_price: 200 }, { text: 'A healthy breakfast', cuisine: 'Healthy' }];
const LUNCH: Idea[] = [
  { text: 'A healthy lunch under ₹300', cuisine: 'Healthy', max_price: 300 }, { text: 'Biryani for two', cuisine: 'Biryani' }, { text: 'A North Indian lunch', cuisine: 'North Indian' }, { text: 'A dosa for lunch', cuisine: 'South Indian', query: 'dosa' }];
const EVENING: Idea[] = [
  { text: 'Evening chaat under ₹200', cuisine: 'Street Food', max_price: 200 }, { text: 'Kuch meetha mangwao', cuisine: 'Desserts' }, { text: 'A light South Indian snack', cuisine: 'South Indian' }];
const DINNER: Idea[] = [
  { text: 'Something spicy under ₹300', min_spice: 3, max_price: 300 }, { text: 'Dinner for two, North Indian', cuisine: 'North Indian' }, { text: 'Biryani for dinner', cuisine: 'Biryani' }, { text: 'Kuch meetha mangwao', cuisine: 'Desserts' }];

export const hourInIndia = () => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(new Date()));

/** Three ideas for the time of day. Each is tried as a search first, so none leads this user to "not sold here". */
export async function suggestions(db: Queryable, user: User, hour = hourInIndia()): Promise<string[]> {
  const now = hour >= 5 && hour < 11 ? MORNING : hour >= 11 && hour < 16 ? LUNCH : hour >= 16 && hour < 19 ? EVENING : DINNER;
  const out = (await usualOrders(db, user.id)).usuals.some(u => u.available) ? ['My usual'] : [];
  for (const { text, ...filter } of [...now, ...DINNER, ...LUNCH]) {
    if (out.length === 3) break;
    if (!out.includes(text) && (await searchRestaurants(db, user, filter)).total_restaurants > 0) out.push(text);
  }
  return out;
}
