import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Llm, Message } from '../src/genie/llm.js';
import { startServer, type TestServer } from './helpers.js';

/** A scripted model: each entry is one reply, either text or [tool, args]. It is allowed to misbehave. */
let script: (string | [string, object] | { cut: string } | Error)[] = [];
let lastMessages: Message[] = [];
const llm: Llm = async (messages, _tools, onText) => {
  lastMessages = structuredClone(messages);
  const next = script.shift() ?? 'done';
  if (next instanceof Error) throw next;
  if (!Array.isArray(next) && typeof next === 'object') { onText(next.cut); return { text: next.cut, toolCalls: [], usage: { input: 10, output: 5 }, cutOff: true }; }
  if (typeof next === 'string') { onText(next); return { text: next, toolCalls: [], usage: { input: 10, output: 5 } }; }
  return { text: '', toolCalls: [{ id: `c${script.length}`, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }], usage: { input: 10, output: 5 } };
};
let s: TestServer, token: string, conv: string | undefined, caller = 0; // each test gets its own address, so the chat rate limit does not add up
beforeAll(async () => { s = await startServer(llm); }, 60_000);
afterAll(() => s.stop());
beforeEach(async () => { conv = undefined; caller++; token = await s.token({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 }); });

async function say(message: string, ...replies: typeof script) {
  script = replies;
  const text = await (await fetch(`${s.base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-forwarded-for': `10.0.0.${caller}` }, body: JSON.stringify({ conversation_id: conv, message }) })).text();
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

const reply = (events: any[]) => events.slice(events.findLastIndex(e => e.type === 'text_reset') + 1).filter(e => e.type === 'text').map(e => e.text).join('');

test('a yes still counts when the model previews again instead of ordering', async () => {
  await say('order D0002', ['add_to_cart', { dish_id: 'D0002' }], ['preview_order', {}], 'Shall I?');
  const a = await say('yes, place it', ['preview_order', {}], ['place_order', { confirmation_id: 'x' }], 'Your order has been placed.');
  expect(a.results.map(r => r.result.error?.code ?? r.result.status)).toEqual(['PREVIEW_STILL_VALID', 'PLACED']);
  expect(reply(a.events)).toBe('Your order has been placed.');
  expect(reply((await say('thanks', 'Enjoy! Your order is on its way.')).events)).toBe('Enjoy! Your order is on its way.');
});

test('the second yes above ₹2000 also survives a repeated preview', async () => {
  await say('six dosas', ['add_to_cart', { dish_id: 'D0001', quantity: 6 }], ['preview_order', {}], 'Confirm?');
  await say('yes', ['place_order', { confirmation_id: 'x' }], 'Again?');
  const a = await say('yes', ['preview_order', {}], ['place_order', { confirmation_id: 'x' }], 'ok');
  expect(a.results[1].result.status).toBe('PLACED');
});

test('a yes does not carry over to a cart that changed after the preview', async () => {
  await say('order D0002', ['add_to_cart', { dish_id: 'D0002' }], ['preview_order', {}], 'Shall I?');
  const post = await fetch(s.base + '/api/cart/items/D0002', { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ quantity: 2 }) });
  expect(post.ok).toBe(true);
  const a = await say('yes', ['preview_order', {}], ['place_order', { confirmation_id: 'x' }], 'Order placed!');
  expect(a.results[1].result.error.code).toBe('NEEDS_USER_YES');
  expect(reply(a.events)).toContain('has not been placed yet');
});

test('a claim that an order was placed is replaced when there is no order', async () => {
  await say('order D0002', ['add_to_cart', { dish_id: 'D0002' }], ['preview_order', {}], 'Shall I?');
  const a = await say('yes', 'Your order has been placed successfully.');
  expect(reply(a.events)).toContain('has not been placed yet');
  await say('hm', 'ok');
  expect(JSON.stringify(lastMessages)).not.toContain('placed successfully');
  expect((await say('yes', ['place_order', { confirmation_id: 'x' }], 'Order placed!')).results[0].result.status).toBe('PLACED');
});

const get = async (path: string, t = token) => (await fetch(s.base + path, { headers: { authorization: `Bearer ${t}` } })).json() as Promise<any>;

test('when the first reply fails, the next message still works', async () => {
  expect((await say('hello', new Error('provider down'))).error).toBeTruthy();
  expect(await get('/api/conversations/latest')).toEqual({ id: null, messages: [] });
  const b = await say('hello again', 'Hi!');
  expect(b.error).toBeUndefined();
  expect(reply(b.events)).toBe('Hi!');
});

test('the latest conversation comes back after a reload, for its owner only', async () => {
  await say('order D0002', ['add_to_cart', { dish_id: 'D0002' }], ['preview_order', {}], 'Shall I?');
  const a = await get('/api/conversations/latest');
  expect(a.id).toBe(conv);
  expect(a.messages.map((m: any) => [m.from, m.text])).toEqual([['you', 'order D0002'], ['genie', 'Shall I?']]);
  expect(a.messages[1].steps.map((x: any) => [x.name, x.ok])).toEqual([['add_to_cart', true], ['preview_order', true]]);
  expect(a.messages[1]).toMatchObject({ waiting: true, preview: { cart: { items: [{ dish_id: 'D0002' }] } } });
  expect((await get('/api/conversations/latest', await s.token({ diet: 'veg' }))).messages).toEqual([]);
  await say('yes', ['place_order', { confirmation_id: 'x' }], 'Order placed!');
  expect((await get('/api/conversations/latest')).messages.at(-1)).toMatchObject({ text: 'Order placed!', steps: [{ name: 'place_order', ok: true }] });
  expect(await get('/api/suggestions')).toContain('My usual');
});
