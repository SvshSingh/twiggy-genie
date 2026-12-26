import { afterAll, beforeAll, expect, test } from 'vitest';
import { startServer, type TestServer } from './helpers.js';

let s: TestServer;
beforeAll(async () => { s = await startServer(); }, 60_000);
afterAll(() => s.stop());
const person = { email: 'A@example.com', password: 'correct horse', city: 'bangalore', diet: 'Veg', allergens: ['peanuts'], budget: 400 };

test('sign up, duplicate, log in, log out, MCP token rotation', async () => {
  const r = await s.post('/api/auth/signup', person);
  expect(r.status).toBe(201);
  const body: any = await r.json();
  expect(body).toMatchObject({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 400 });
  expect(JSON.stringify(body)).not.toMatch(/password|hash/);
  const set = r.headers.get('set-cookie')!;
  expect(set).toMatch(/HttpOnly/i); expect(set).toMatch(/SameSite=Lax/i);
  const cookie = set.split(';')[0]!;
  const me = (path = '/api/me', init: RequestInit = {}) => fetch(s.base + path, { ...init, headers: { cookie } });
  expect((await me()).status).toBe(200);
  expect((await s.post('/api/auth/signup', person)).status).toBe(409);
  expect((await s.post('/api/auth/login', { email: person.email, password: 'wrong' })).status).toBe(401);
  expect((await s.post('/api/auth/login', { email: 'a@EXAMPLE.com', password: person.password })).status).toBe(200);
  const mint = async () => ((await (await me('/api/me/mcp-token', { method: 'POST' })).json()) as any).token;
  const first = await mint(), second = await mint();
  expect((await s.post('/mcp', {}, first)).status).toBe(401);
  await s.mcp(second);
  await me('/api/auth/logout', { method: 'POST' });
  expect((await me()).status).toBe(401);
  const [{ n }] = await s.db.query(`SELECT count(*)::int n FROM tokens WHERE token_hash LIKE 'twg_%'`) as any;
  expect(n).toBe(0);
});

test('bad profiles are rejected with 400', async () => {
  for (const p of [{ city: 'Paris' }, { diet: 'keto' }, { budget: -5 }, { allergens: 'peanut' }]) expect((await s.post('/api/eval/token', p)).status).toBe(400);
  expect((await fetch(`${s.base}/api/cart`)).status).toBe(401);
});

test('REST API enforces the same guardrails', async () => {
  const t = await s.token({ ...person });
  expect((await s.post('/api/cart/items', { dish_id: 'D0002' }, t)).status).toBe(422);
  expect((await s.post('/api/orders', { confirmation_id: 'x' }, t)).status).toBe(409);
});
