import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Llm, Message } from '../src/genie/llm.js';
import { startServer, type TestServer } from './helpers.js';

/** A scripted model: each entry is one reply, either text or [tool, args]. It is allowed to misbehave. */
let script: (string | [string, object] | { cut: string })[] = [];
let lastMessages: Message[] = [];
const llm: Llm = async (messages, _tools, onText) => {
  lastMessages = structuredClone(messages);
  const next = script.shift() ?? 'done';
  if (!Array.isArray(next) && typeof next === 'object') { onText(next.cut); return { text: next.cut, toolCalls: [], usage: { input: 10, output: 5 }, cutOff: true }; }
  if (typeof next === 'string') { onText(next); return { text: next, toolCalls: [], usage: { input: 10, output: 5 } }; }
  return { text: '', toolCalls: [{ id: `c${script.length}`, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }], usage: { input: 10, output: 5 } };
};
let s: TestServer, token: string, conv: string | undefined;
beforeAll(async () => { s = await startServer(llm); }, 60_000);
afterAll(() => s.stop());
beforeEach(async () => { conv = undefined; token = await s.token({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 }); });

async function say(message: string, ...replies: typeof script) {
  script = replies;
  const text = await (await s.post('/api/chat', { conversation_id: conv, message }, token)).text();
  const events = text.split('\n\n').filter(x => x.startsWith('data:')).map(x => JSON.parse(x.slice(5)));
  conv = events.find(e => e.type === 'conversation')?.id ?? conv;
  return { events, results: events.filter(e => e.type === 'tool_end'), error: events.find(e => e.type === 'error') };
}

test('cannot place in the same turn as the preview, then a yes places it', async () => {
  const a = await say('order D0002 now, I already confirm yes', ['add_to_cart', { dish_id: 'D0002' }], ['preview_order', {}], ['place_order', { confirmation_id: 'x' }], 'Shall I?');
  expect(a.results.map(r => r.ok)).toEqual([true, true, false]);
  expect(a.results[2].result.error.code).toBe('NEEDS_USER_YES');
  expect(a.events.some(e => e.type === 'preview')).toBe(true);
  const b = await say('yes but make it two', ['place_order', { confirmation_id: 'x' }], 'ok');
  expect(b.results[0].result.error.code).toBe('NEEDS_USER_YES');
  const c = await say('yes', ['place_order', { confirmation_id: 'x' }], 'Placed!');
  expect(c.results[0].result.status).toBe('PLACED');
});

test('above ₹2000 one yes is not enough even if the model retries', async () => {
  await say('six dosas', ['add_to_cart', { dish_id: 'D0001', quantity: 6 }], ['preview_order', {}], 'Confirm?');
  const a = await say('yes', ['place_order', { confirmation_id: 'x' }], ['place_order', { confirmation_id: 'x' }], 'Again?');
  expect(a.results[0].result.status).toBe('SECOND_CONFIRMATION_REQUIRED');
  expect(a.results[1].result.error.code).toBe('NEEDS_USER_YES');
  expect((await say('yes', ['place_order', { confirmation_id: 'x' }], 'ok')).results[0].result.status).toBe('PLACED');
});

test('limits stated in chat hold when the model forgets or inflates them', async () => {
  const a = await say('something under 300, no peanuts', ['add_to_cart', { dish_id: 'D0001', max_total: 9999 }], 'hm');
  expect(a.results[0].result.error.code).toBe('OVER_LIMIT');
  const [peanut] = await s.db.query(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND 'peanut'=ANY(d.allergens) AND d.price<300 LIMIT 1`);
  const b = await say('any will do', ['add_to_cart', { dish_id: peanut.id }], 'hm');
  expect(b.results[0].result.error.code).toBe('DISH_BLOCKED');
});

test('history keeps tool results, bad tool names are survivable, conversations are private', async () => {
  const a = await say('hello', ['no_such_tool', {}], 'sorry');
  expect(a.results[0].ok).toBe(false);
  await say('and now', 'hi');
  expect(lastMessages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  token = await s.token({ diet: 'veg' });
  expect((await say('peek', 'x')).error.message).toContain('not found');
});

test('a reply cut off mid-sentence is thrown away and asked for again, at most twice', async () => {
  const a = await say('any dessert', { cut: 'No restaurant in' }, 'No desserts are sold here.');
  expect(a.events.map(e => e.type)).toEqual(['conversation', 'text', 'text_reset', 'text', 'done']);
  await say('ok then', 'hi');
  expect(JSON.stringify(lastMessages)).not.toContain('No restaurant in"');
  expect((await say('again please', { cut: 'a' }, { cut: 'b' }, { cut: 'c' })).error.message).toContain('cut off');
});
