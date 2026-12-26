/** Deterministic reading of the user's own words. These rules hold even when the model gets it wrong. */
import { lookupAllergen, type Constraints } from '../domain.js';

const YES = /\b(yes|yep|yeah|yup|ya|ok|okay|sure|confirm|confirmed|go ahead|do it|place (it|the order|my order)|order it|ha{1,2}n?|haanji|ji|theek hai|thik hai|kar ?do|kardo|mangwa ?do|manga ?do|bilkul)\b/i;
const NOT_A_PLAIN_YES = /\b(no|not|don'?t|dont|never|nahi|nahin|mat|wait|ruko|stop|cancel|but|lekin|change|instead|swap|replace|add|remove|make it|also|actually|without|if|show|see|find|search|forget|later|other|another|different|what|which|how)\b|\?/i;

/** Only a short, unconditional yes may place an order. "yes but make it two" is an edit, not consent. */
export const isPlainYes = (text: string) => text.trim().split(/\s+/).length <= 12 && YES.test(text) && !NOT_A_PLAIN_YES.test(text);

const PLACED = new RegExp([
  String.raw`\border\b[^.!?\n]*\b(?:placed|confirmed|complete|on (?:its|the) way)\b`, String.raw`\bit(?:'s| is| has been)\b[^.!?\n]*\b(?:placed|confirmed|on (?:its|the) way)\b`,
  String.raw`\b(?:placed|confirmed)\b[^.!?\n]*\border\b`, String.raw`\b(?:order|place|confirm)\b[^.!?\n]*\b(?:ho ga(?:ya|yi)|kar di(?:ya|yi)?)\b`, 'ऑर्डर[^.!?।\\n]*(?:हो गया|कर दिया)',
].join('|'), 'i');
const NOT_YET = /\b(?:not|never|before|once|until|after|when|if|can|could|shall|should|would|will be|want|ready|to be|nahi|nahin|yet)\b|n't\b|नहीं|\?/i;
/** Does this reply tell the user that an order went through? Questions, conditions and denials do not count. */
export const claimsPlaced = (reply: string) => reply.replace(/\*/g, '').replace(/’/g, "'").split(/(?<=[.!?।])\s+|\n+/).some(s => PLACED.test(s) && !NOT_YET.test(s));

// Roman-script Hindi words that are not also English words or dish names. "main", "do", "to" and "se" are left out on purpose.
const HINDI = /[\u0900-\u097F]+|\b(hai|hain|kya|nahi|nahin|mujhe|muje|chahiye|chahte|chahenge|karo|karna|kardo|kar|mein|aap|aapko|aapka|kuch|kuchh|accha|acha|khana|yaar|bhai|bhej|mangwa|manga|mangao|wala|wali|aur|abhi|liye|haan|haanji|ji|theek|thik|raat|bhook|bhi|koi|yahan|sakte|dikhao|batao|lekin|bina|andar)\b/gi;
export const hindiWords = (text: string) => text.match(HINDI)?.length ?? 0;

export type Language = 'English' | 'Hinglish' | 'Hindi';
/** The language to answer in, or undefined when a short message such as "yes" or "2" does not show one. */
export function readLanguage(text: string): Language | undefined {
  if (/[\u0900-\u097F]/.test(text)) return 'Hindi';
  if (hindiWords(text)) return 'Hinglish';
  return text.trim().split(/\s+/).length >= 3 ? 'English' : undefined;
}

const MONEY = String.raw`(?:₹|rs\.?|inr|rupees)?\s*(\d[\d,]*)(?![\d,])(?!\s*(?:min|hour|hr|km|star|kilomet))`;
const BEFORE = new RegExp(String.raw`\b(?:under|below|within|less than|upto|up to|at most|max(?:imum)?|not more than|no more than|budget(?:\s+(?:is|of|to))?)\s*:?\s*${MONEY}`, 'gi');
const AFTER = /(?:₹|rs\.?\s*)?(\d[\d,]*)\s*(?:rupees|rs|rupaye)?\s*(?:ke andar|se kam|tak\b|max\b|or less)/gi;

export function readConstraints(text: string): Constraints {
  const out: Constraints = {};
  const amounts = [...text.matchAll(BEFORE), ...text.matchAll(AFTER)].map(m => Number(m[1]!.replace(/,/g, ''))).filter(n => n >= 20);
  if (amounts.length) out.max_total = amounts.at(-1);

  const avoid = new Set<string>();
  const scan = (chunk: string) => { for (const w of chunk.match(/tree[\s_-]nuts?|[a-z]+/gi) ?? []) lookupAllergen(w).forEach(a => avoid.add(a)); };
  for (const m of text.matchAll(/\b(?:allergic to|allergy to|avoid)\b([^.;!?]*)/gi)) scan(m[1]!.split(/\b(?:but|and i|i want|i'd like|give|get|order)\b/i)[0]!);
  for (const m of text.matchAll(/\b(?:no|without|bina)\s+((?:any\s+)?[a-z_-]+(?:\s+nuts?)?(?:\s+(?:or|and)\s+[a-z_-]+)*)/gi)) scan(m[1]!);
  for (const m of text.matchAll(/\b((?:tree[\s_-])?[a-z]+)(?:[\s-]+free\b|\s+allergy\b)/gi)) scan(m[1]!);
  if (avoid.size) out.avoid_allergens = [...avoid];

  if (/\bjain\b/i.test(text)) out.diet = 'jain';
  else if (/\b(?:i am|i'm|im|main)\s+(?:a\s+)?(?:pure\s+)?veg(?:etarian)?\b|\b(?:only|pure)\s+veg\b|\bveg(?:etarian)?\s+only\b/i.test(text)) out.diet = 'veg';
  return out;
}

/** A new spending limit replaces the old one; allergies accumulate; diet stays once stated. */
export const mergeConstraints = (a: Constraints, b: Constraints): Constraints => ({
  max_total: b.max_total ?? a.max_total,
  avoid_allergens: [...new Set([...(a.avoid_allergens ?? []), ...(b.avoid_allergens ?? [])])],
  diet: b.diet ?? a.diet,
});
