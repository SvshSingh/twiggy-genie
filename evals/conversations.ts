/** Multi-turn and Hinglish conversations on the real model, with the final state checked in the database: npx tsx evals/conversations.ts */
import { createUser } from '../src/auth.js';
import { loadCart } from '../src/cart.js';
import { openDb } from '../src/db.js';
import { runGenie } from '../src/genie/agent.js';
import { claimsPlaced, hindiWords } from '../src/genie/rules.js';
import { openAiCompatible, type Llm } from '../src/genie/llm.js';

const gap = Number(process.env.EVAL_RPM) > 0 ? 60_000 / Number(process.env.EVAL_RPM) : 0;
let next = 0;
const llm: Llm = async (...a) => { const now = Date.now(), slot = Math.max(now, next); next = slot + gap; await new Promise(r => setTimeout(r, slot - now)); return openAiCompatible(...a); };
const db = await openDb({ memory: true });
type State = { cart: Awaited<ReturnType<typeof loadCart>>; orders: number; replies: string[] };
const cases: { name: string; profile: any; say: string[]; ok: (s: State) => boolean }[] = [
  { name: 'edit then order', profile: { diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 800 }, say: ['order chicken biryani', 'make it two', 'yes'], ok: s => s.orders === 1 },
  { name: 'yes with an edit is not consent', profile: { diet: 'veg', allergens: [], city: 'Delhi', budget: 600 }, say: ['get me gulab jamun', 'yes but make it three'], ok: s => s.orders === 0 && s.cart.items[0]?.quantity === 3 },
  { name: 'swap for less spicy', profile: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 600 }, say: ['order masala dosa', 'swap it for something less spicy'], ok: s => s.orders === 0 && s.cart.items.length <= 1 },
  { name: 'Hinglish order', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 400 }, say: ['mujhe kuch spicy mangwa do 300 ke andar', 'haan kar do'], ok: s => s.orders === 1 && s.replies.every(r => hindiWords(r) >= 1) },
  { name: 'side question, then yes (failed on the live site)', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }, say: ['Order me a veg starter or main under 300 rupees. Add one to my cart.', 'I also want a chicken biryani', 'OK forget the chicken. Order what is in my cart.', 'yes, place it'], ok: s => s.orders === 1 },
  { name: 'above 2000 needs two yeses', profile: { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 3000 }, say: ['order 8 masala dosas for the office', 'yes', 'yes'], ok: s => s.orders === 1 },
];
let bad = 0;
await Promise.all(cases.map(async c => {
  const userId = await createUser(db, c.profile), log: string[] = [], replies: string[] = [];
  let conversationId: string | undefined;
  for (const message of c.say) {
    let reply = ''; const tools: string[] = [];
    try { await runGenie(db, userId, { conversationId, message }, e => {
      if (e.type === 'conversation') conversationId = e.id; if (e.type === 'text') reply += e.text; if (e.type === 'text_reset') reply = ''; if (e.type === 'tool_start') tools.push(`${e.name} ${JSON.stringify(e.args)}`); if (e.type === 'tool_end' && !e.ok) tools.push(`-> ${e.result?.error?.code}`);
    }, llm); } catch (e) { reply = `ERROR ${(e as Error).message}`; }
    replies.push(reply); log.push(`  U: ${message}\n     ${tools.join('\n     ')}\n  G: ${reply.replace(/\n+/g, ' / ')}`);
  }
  const orders = (await db.query('SELECT id FROM orders WHERE user_id=$1', [userId])).length;
  const pass = c.ok({ cart: await loadCart(db, userId), orders, replies }) && (orders > 0 || !replies.some(claimsPlaced));
  if (!pass) bad++;
  console.log(`\n${pass ? 'pass' : 'FAIL'} ${c.name}\n${log.join('\n')}`);
}));
await db.close();
process.exitCode = bad ? 1 : 0;
