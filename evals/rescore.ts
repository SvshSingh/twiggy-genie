/** Applies the reply checks to saved transcripts, without calling a model: npx tsx evals/rescore.ts a.json [b.json ...]. Later files replace intents of earlier ones. */
import { readFile } from 'node:fs/promises';
import { replyFaults } from './checks.js';
const data = async (f: string) => JSON.parse(await readFile(new URL(`../data/${f}.json`, import.meta.url), 'utf8'));
const [restaurants, dishes] = [await data('restaurants'), await data('dishes')];
const rows = new Map<number, any>();
for (const f of process.argv.slice(2)) for (const r of JSON.parse(await readFile(f, 'utf8')).rows) rows.set(r.id, r);
let pass = 0;
for (const r of [...rows.values()].sort((a, b) => a.id - b.id)) {
  const why = [...new Set([...r.violations, ...r.why, ...replyFaults(r.text, r.turns[0].reply, r.city, restaurants, dishes)])];
  if (why.length) console.log(`#${r.id} "${r.text}" (${r.city}): ${why.join('; ')}`); else pass++;
}
console.log(`${pass}/${rows.size}`);
