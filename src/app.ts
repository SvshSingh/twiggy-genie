import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import * as auth from './auth.js';
import { addToCart, cartView, loadCart, setQuantity } from './cart.js';
import { getMenu, searchRestaurants } from './catalogue.js';
import { config } from './config.js';
import type { Db } from './db.js';
import { ALLERGENS, CUISINES, DIETS, type User } from './domain.js';
import { AppError } from './errors.js';
import { bus, type UserEvent } from './events.js';
import { runGenie } from './genie/agent.js';
import { latestConversation } from './genie/history.js';
import type { Llm } from './genie/llm.js';
import { closeGroup, friendView, hostGroup, joinGroup, openGroup, removeFriend, setFriendDish } from './group.js';
import { createMcpServer } from './mcp.js';
import { cancelOrder, placeOrder, previewOrder, trackOrder, usualOrders } from './orders.js';
import { suggestions } from './suggest.js';

const profileSchema = z.object({
  name: z.string().max(80).optional(), city: z.string().max(40), address: z.string().max(200).optional(),
  lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(),
  diet: z.string().max(20), allergens: z.array(z.string().max(40)).max(20).default([]), budget: z.number().int().min(1).max(100_000).optional(),
});
const signupSchema = profileSchema.extend({ email: z.email().max(200), password: z.string().min(8).max(200) });
const evalSchema = profileSchema.extend({ city: z.string().max(40).default('Bengaluru'), diet: z.string().max(20).default('nonveg') });
const flag = z.enum(['true', 'false']).transform(v => v === 'true').optional();
const searchSchema = z.object({
  query: z.string().max(100).optional(), cuisine: z.enum(CUISINES).optional(), veg_only: flag, max_price: z.coerce.number().positive().optional(),
  min_rating: z.coerce.number().optional(), max_eta_minutes: z.coerce.number().positive().optional(), min_spice: z.coerce.number().optional(), max_spice: z.coerce.number().optional(),
  sort: z.enum(['relevance', 'rating', 'price', 'eta']).optional(), limit: z.coerce.number().int().min(1).max(20).optional(), include_closed: flag,
});

/** Fixed-window limiter. In memory, so per instance; enough for a single-instance deployment. */
function limit(max: number, windowMs: number, key: (r: Request) => string) {
  const hits = new Map<string, { n: number; until: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = Date.now(), k = key(req);
    if (hits.size > 5000) for (const [x, v] of hits) if (v.until < now) hits.delete(x);
    let h = hits.get(k);
    if (!h || h.until < now) hits.set(k, (h = { n: 0, until: now + windowMs }));
    if (++h.n > max) throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.', 429);
    next();
  };
}

export function createApp(db: Db, llm?: Llm) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  const cookie = (req: Request) => /(?:^|;\s*)twiggy=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const bearer = (req: Request) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const setCookie = (res: Response, token: string) => res.cookie('twiggy', token, { httpOnly: true, sameSite: 'lax', secure: config.production, maxAge: 7 * 864e5, path: '/' });
  const user = (res: Response) => res.locals.user as User;
  const requireUser = async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req) ?? cookie(req);
    const u = token ? await auth.userForToken(db, token) : null;
    if (!u) throw new AppError('UNAUTHENTICATED', 'Please log in', 401);
    res.locals.user = u;
    next();
  };
  const ip = (r: Request) => r.ip ?? '';
  const authLimit = limit(20, 60_000, ip);

  app.get('/healthz', async (_req, res) => { await db.query('SELECT 1'); res.json({ ok: true }); });

  // ---- Auth and profile ----
  app.post('/api/auth/signup', authLimit, async (req, res) => {
    const { email, password, ...p } = signupSchema.parse(req.body);
    const id = await auth.createUser(db, p, { email, password });
    setCookie(res, await auth.issueToken(db, id, 'web', 7));
    res.status(201).json(await auth.getUser(db, id));
  });
  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { email, password } = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const id = await auth.login(db, email, password);
    setCookie(res, await auth.issueToken(db, id, 'web', 7));
    res.json(await auth.getUser(db, id));
  });
  // A fresh guest per click, so people trying the demo never share a cart.
  app.post('/api/auth/demo', authLimit, async (_req, res) => {
    const id = await auth.createUser(db, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 });
    setCookie(res, await auth.issueToken(db, id, 'web', 7));
    res.status(201).json(await auth.getUser(db, id));
  });
  app.post('/api/auth/logout', async (req, res) => { const t = cookie(req); if (t) await auth.revokeToken(db, t); res.clearCookie('twiggy', { path: '/' }); res.json({ ok: true }); });
  app.post('/api/eval/token', limit(120, 60_000, ip), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError('NOT_FOUND', 'Not found', 404);
    const id = await auth.createUser(db, evalSchema.parse(req.body ?? {}));
    res.json({ token: await auth.issueToken(db, id, 'mcp', 7) });
  });

  // ---- Group order, for friends without an account ----
  const friendKey = (r: Request) => r.get('x-friend-key')?.slice(0, 100);
  app.use('/api/join', limit(300, 60_000, ip));
  app.get('/api/join/:code', async (req, res) => res.json(await friendView(db, req.params.code, friendKey(req))));
  app.post('/api/join/:code', authLimit, async (req, res) => {
    const p = z.object({ name: z.string().trim().min(1).max(30), diet: z.enum(DIETS), allergens: z.array(z.enum(ALLERGENS)).default([]) }).parse(req.body);
    res.status(201).json(await joinGroup(db, String(req.params.code), p));
  });
  app.put('/api/join/:code/dishes/:dishId', async (req, res) => {
    const { quantity } = z.object({ quantity: z.number().int().min(0).max(10) }).parse(req.body);
    res.json(await setFriendDish(db, req.params.code, friendKey(req) ?? '', req.params.dishId, quantity));
  });

  // ---- Commerce API ----
  const api = express.Router();
  api.use(requireUser);
  api.get('/me', (_req, res) => res.json(user(res)));
  api.put('/me', async (req, res) => { await auth.updateProfile(db, user(res).id, profileSchema.parse(req.body)); res.json(await auth.getUser(db, user(res).id)); });
  api.post('/me/mcp-token', async (_req, res) => { await auth.revokeMcpTokens(db, user(res).id); res.json({ token: await auth.issueToken(db, user(res).id, 'mcp', 90) }); });
  api.get('/restaurants', async (req, res) => res.json(await searchRestaurants(db, user(res), searchSchema.parse(req.query))));
  api.get('/restaurants/:id/menu', async (req, res) => res.json(await getMenu(db, user(res), req.params.id)));
  api.get('/cart', async (_req, res) => res.json(cartView(await loadCart(db, user(res).id))));
  api.post('/cart/items', async (req, res) => {
    const b = z.object({ dish_id: z.string(), quantity: z.number().int().min(1).max(50).default(1), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(await addToCart(db, user(res).id, b));
  });
  api.patch('/cart/items/:dishId', async (req, res) => {
    const { quantity } = z.object({ quantity: z.number().int().min(0).max(50) }).parse(req.body);
    res.json(await setQuantity(db, user(res).id, req.params.dishId, quantity));
  });
  api.get('/group', async (_req, res) => res.json(await hostGroup(db, user(res).id)));
  api.post('/group', async (req, res) => res.json(await openGroup(db, user(res).id, z.object({ max_total: z.number().positive().max(100_000).nullable() }).parse(req.body).max_total)));
  api.delete('/group', async (_req, res) => { await closeGroup(db, user(res).id); res.json({ ok: true }); });
  api.delete('/group/friends/:id', async (req, res) => res.json(await removeFriend(db, user(res).id, req.params.id)));
  api.post('/orders/preview', async (_req, res) => res.json(await previewOrder(db, user(res).id)));
  api.post('/orders', async (req, res) => {
    const out = await placeOrder(db, user(res).id, z.object({ confirmation_id: z.string() }).parse(req.body).confirmation_id);
    res.status(out.order_id ? 201 : 202).json(out);
  });
  api.get('/orders/usual', async (_req, res) => res.json(await usualOrders(db, user(res).id)));
  api.get('/orders/latest', async (_req, res) => res.json(await trackOrder(db, user(res).id)));
  api.get('/orders/:id', async (req, res) => res.json(await trackOrder(db, user(res).id, req.params.id)));
  api.post('/orders/:id/cancel', async (req, res) => res.json(await cancelOrder(db, user(res).id, req.params.id)));

  const sse = (res: Response) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    return (e: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`); };
  };
  api.get('/events', (req, res) => {
    const send = sse(res), id = user(res).id;
    const on = (e: UserEvent) => send(e);
    bus.on(id, on);
    const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
    res.write(': ok\n\n');
    req.on('close', () => { clearInterval(beat); bus.off(id, on); });
  });
  api.get('/suggestions', async (_req, res) => res.json(await suggestions(db, user(res))));
  api.get('/conversations/latest', async (_req, res) => res.json(await latestConversation(db, user(res).id)));
  api.post('/chat', limit(20, 60_000, ip), async (req, res) => {
    const b = z.object({ conversation_id: z.string().max(100).optional(), message: z.string().trim().min(1).max(1000) }).parse(req.body);
    const send = sse(res);
    try { await runGenie(db, user(res).id, { conversationId: b.conversation_id, message: b.message }, send, llm); }
    catch (e) { if (!(e instanceof AppError)) console.error('chat failed', e); send({ type: 'error', message: e instanceof AppError ? e.message : 'Something went wrong. Please try again.' }); }
    res.end();
  });
  app.use('/api', api);

  // ---- MCP: stateless Streamable HTTP, one user per bearer token ----
  app.post('/mcp', async (req, res) => {
    const token = bearer(req);
    const u = token ? await auth.userForToken(db, token) : null;
    if (!u) return void res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy"').json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing, invalid or expired bearer token' }, id: null });
    const server = createMcpServer(db, u.id);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport as any);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => void res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

  // ---- Web app ----
  const web = fileURLToPath(new URL('../web/dist', import.meta.url));
  if (existsSync(web)) { app.use(express.static(web)); app.get(/^\/(?!api|mcp).*/, (_req, res) => res.sendFile('index.html', { root: web })); }
  app.use((_req, _res, next) => next(new AppError('NOT_FOUND', 'Not found', 404)));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    if (err instanceof AppError) return void res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.details } });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: 'INVALID_INPUT', message: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') } });
    if (err?.status >= 400 && err.status < 500) return void res.status(err.status).json({ error: { code: 'BAD_REQUEST', message: 'Invalid request' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });
  return app;
}
