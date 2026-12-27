import type { Queryable } from '../db.js';
import type { Message } from './llm.js';

export interface PastStep { id: string; name: string; args: unknown; ok: boolean; result: any }
export interface PastMessage { from: 'you' | 'genie'; text: string; steps: PastStep[]; preview?: any; waiting?: boolean }
const parse = (s: unknown) => { try { return JSON.parse(String(s)); } catch { return null; } };

/** The user's latest conversation in the shape the chat page draws, so a reload loses nothing. */
export async function latestConversation(db: Queryable, userId: string) {
  const [row] = await db.query<{ id: string; messages: Message[]; state: { pending?: unknown } }>(
    `SELECT id,messages,state FROM conversations WHERE user_id=$1 AND messages <> '[]'::jsonb ORDER BY updated_at DESC LIMIT 1`, [userId]);
  if (!row) return { id: null, messages: [] };
  const out: PastMessage[] = [];
  for (const m of row.messages as any[]) {
    if (m.role === 'user') { out.push({ from: 'you', text: m.content, steps: [] }, { from: 'genie', text: '', steps: [] }); continue; }
    const reply = out.at(-1);
    if (!reply) continue;
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) reply.steps.push({ id: c.id, name: c.function.name, args: parse(c.function.arguments), ok: false, result: null });
      if (!m.tool_calls?.length) reply.text = m.content ?? '';
    } else if (m.role === 'tool') {
      const step = reply.steps.find(s => s.id === m.tool_call_id && s.result === null), result = parse(m.content);
      if (!step) continue;
      step.result = result; step.ok = Boolean(result) && !result.error;
      if (step.name === 'preview_order' && step.ok) reply.preview = result;
    }
  }
  const last = out.at(-1);
  if (last?.preview) last.waiting = Boolean(row.state.pending);
  return { id: row.id, messages: out };
}
