import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import type { Llm } from '../src/genie/llm.js';

export async function startServer(llm?: Llm) {
  const db = await openDb({ memory: true });
  const server = createApp(db, llm).listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  const post = (path: string, body: unknown, token?: string) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const token = async (profile: object) => ((await (await post('/api/eval/token', profile)).json()) as any).token as string;
  const mcp = async (t: string) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${t}` } } }) as any);
    clients.push(client);
    await client.listTools(); // makes the client validate every result against its output schema
    return async (name: string, args: object = {}) => {
      const r: any = await client.callTool({ name, arguments: args as any });
      return { error: r.isError ? (safe(r.content[0].text)?.error?.code ?? 'SCHEMA') : null, data: r.structuredContent, raw: JSON.stringify(r) };
    };
  };
  return { db, base, post, token, mcp, login: async (p: object) => mcp(await token(p)),
    stop: async () => { await Promise.all(clients.map(c => c.close())); server.closeAllConnections(); await new Promise(r => server.close(r)); await db.close(); } };
}
const safe = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
export type TestServer = Awaited<ReturnType<typeof startServer>>;
