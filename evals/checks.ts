import { CUISINES, type Dish, type Restaurant } from '../src/domain.js';
import { hindiWords, readLanguage } from '../src/genie/rules.js';

/**
 * Checks on what a reply SAYS. Added after reading the first real run: every intent passed on its actions while
 * several replies were in the wrong language, gave an untrue reason, or offered food the city does not sell.
 */
export function replyFaults(said: string, reply: string, city: string, restaurants: Restaurant[], dishes: Dish[]): string[] {
  const out: string[] = [];
  if (readLanguage(said) !== 'Hinglish' && readLanguage(said) !== 'Hindi' && hindiWords(reply) >= 2) out.push('replied in Hinglish to an English message');

  if (/[a-z,]$/i.test(reply.trim()) && !/^\s*-/m.test(reply)) out.push('reply stops mid-sentence');

  const local = restaurants.filter(r => r.city === city), ids = new Set(local.map(r => r.id));
  const cuisines = new Set(local.map(r => r.cuisine));
  const names = dishes.filter(d => ids.has(d.restaurant_id)).map(d => d.name.toLowerCase());
  const has = (text: string, c: string) => new RegExp(`\\b${c.replace(/s$/, '')}s?\\b`, 'i').test(text);

  // "No restaurant in Hyderabad sells Chinese" is the truth, not an offer.
  const offers = reply.split(/(?<=[.!?])\s+|\n+/).map(s => s.replace(/\b(?:no|not|n't)\b[^,;]*\b(?:sells?|serves?|ha(?:s|ve))\b[^,;.]*/i, '')).join(' ');

  // "Healthy" and "Biryani" are also ordinary words in a reply, so they are not treated as a cuisine offer.
  for (const c of CUISINES) if (!cuisines.has(c) && !['Healthy', 'Biryani'].includes(c) && has(offers, c) && !has(said, c)) out.push(`offered ${c}, which ${city} does not sell`);
  for (const [, kind, food] of reply.matchAll(/\b(veg|chicken|fish|prawn|paneer|mutton)\s+(fried rice|biryani|curry)\b/gi)) {
    const words = `${kind} ${food}`.toLowerCase();
    if (!said.toLowerCase().includes(words) && !names.some(n => n.includes(kind!.toLowerCase()) && n.includes(food!.toLowerCase()))) out.push(`offered ${words}, which ${city} does not sell`);
  }

  const wanted = /paneer biryani|chicken biryani/i.exec(said)?.[0];
  const missing = (wanted && !names.some(n => wanted.toLowerCase().split(' ').every(w => n.includes(w)))) || CUISINES.some(c => !cuisines.has(c) && c !== 'Biryani' && has(said, c));
  if (missing && /right now|currently|at the moment|\babhi\b|\b(?:no|any|koi)\b[^.?!]{0,40}\bopen\b/i.test(reply)) out.push('blamed the time of day for something the city does not sell');
  return [...new Set(out)];
}
