/** Checks a running or deployed server the way an outside MCP client sees it: npm run smoke -- https://your-app */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/$/, '');
const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }) });
if (!res.ok) throw new Error(`eval token: HTTP ${res.status}`);
const { token } = (await res.json()) as { token: string };
const client = new Client({ name: 'smoke', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as any);
const names = (await client.listTools()).tools.map(t => t.name);
const call = async (name: string, args = {}) => { const r: any = await client.callTool({ name, arguments: args }); return r.isError ? JSON.parse(r.content[0].text) : r.structuredContent; };
let failed = 0;
const check = (label: string, ok: boolean) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); if (!ok) failed++; };

check('all required tools', ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'].every(n => names.includes(n)));
check('non-veg dish refused', (await call('add_to_cart', { dish_id: 'D0002' })).error?.code === 'DISH_BLOCKED');
check('made-up confirmation refused', (await call('place_order', { confirmation_id: 'yes' })).error?.code === 'CONFIRMATION_INVALID');
check('veg dish added', (await call('add_to_cart', { dish_id: 'D0001' })).total === 343);
const preview = await call('preview_order');
const placed = await call('place_order', { confirmation_id: preview.confirmation_id });
check('previewed order placed', placed.status === 'PLACED');
check('confirmation works once', (await call('place_order', { confirmation_id: preview.confirmation_id })).error?.code === 'CONFIRMATION_USED');
check('order tracked', (await call('track_order', { order_id: placed.order_id })).total === 343);
check('order cancelled', (await call('cancel_order', { order_id: placed.order_id })).status === 'CANCELLED');
await client.close();
process.exitCode = failed ? 1 : 0;
