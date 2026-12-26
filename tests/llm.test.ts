import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { config } from '../src/config.js';
import { openAiCompatible } from '../src/genie/llm.js';

let server: Server, calls = 0, cut = false;
const chunks = [
  { choices: [{ delta: { content: 'Let me ' } }] }, { choices: [{ delta: { content: 'look 🍛' } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'get_menu', arguments: '{"rest' }, extra_content: { google: { thought_signature: 'sig' } } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'aurant_id":"R001"}' } }, { index: 1, id: 'b', function: { name: 'view_cart', arguments: '{}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 150 } },
];
beforeAll(async () => {
  server = createServer(async (_q, r) => {
    if (calls++ === 0) { r.writeHead(429, { 'retry-after': '0.01' }).end(); return; }
    if (cut) { r.writeHead(200); r.end(`data: ${JSON.stringify(chunks[0])}\n\n`); return; }
    const bytes = Buffer.from(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
    r.writeHead(200);
    for (let i = 0; i < bytes.length; i += 37) { r.write(bytes.subarray(i, i + 37)); await new Promise(f => setImmediate(f)); } // split mid-line and mid-character
    r.end();
  }).listen(0);
  await new Promise(f => server.once('listening', f));
  Object.assign(config.llm, { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'k', model: 'm' });
});
afterAll(() => { server.close(); });

test('retries, reassembles split tool calls, keeps thought signatures, counts thinking tokens', async () => {
  let streamed = '';
  const r = await openAiCompatible([{ role: 'user', content: 'hi' }], [], t => { streamed += t; });
  expect(calls).toBe(2);
  expect(streamed).toBe('Let me look 🍛');
  expect(r.toolCalls).toEqual([
    { id: 'a', type: 'function', function: { name: 'get_menu', arguments: '{"restaurant_id":"R001"}' }, extra_content: { google: { thought_signature: 'sig' } } },
    { id: 'b', type: 'function', function: { name: 'view_cart', arguments: '{}' } }]);
  expect(r.usage).toEqual({ input: 100, output: 50 });
  expect(r.cutOff).toBe(false);
});

test('a stream that ends without a finish reason is reported as cut off', async () => {
  cut = true;
  const r = await openAiCompatible([{ role: 'user', content: 'hi' }], [], () => {});
  expect(r).toMatchObject({ text: 'Let me ', cutOff: true });
});
