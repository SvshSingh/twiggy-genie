import { config } from '../config.js';
import { AppError } from '../errors.js';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: unknown }
export type Message = { role: 'system' | 'user'; content: string } | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] } | { role: 'tool'; tool_call_id: string; content: string };
export interface ToolDef { type: 'function'; function: { name: string; description?: string; parameters: unknown } }
export interface Usage { input: number; output: number }
export interface LlmReply { text: string; toolCalls: ToolCall[]; usage: Usage; /** true when the stream ended without a proper finish, so the text or tool calls may be incomplete */ cutOff?: boolean }
export type Llm = (messages: Message[], tools: ToolDef[], onText: (t: string) => void) => Promise<LlmReply>;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function post(body: unknown): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | undefined;
    try {
      res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llm.apiKey}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
      });
    } catch (e) { if (attempt >= 3) throw new AppError('LLM_UNAVAILABLE', 'The assistant is unreachable right now', 502); }
    if (res?.ok) return res;
    const detail = res ? await res.text() : '';
    if (res && (![429, 500, 502, 503, 504].includes(res.status) || attempt >= 3)) {
      console.error('LLM error', res.status, detail.slice(0, 500));
      throw new AppError('LLM_UNAVAILABLE', res.status === 429 ? 'The assistant is busy. Try again in a minute.' : 'The assistant is unavailable right now', 502);
    }
    // Gemini sends no Retry-After header; it writes "Please retry in 31.7s." in the body.
    const wait = Number(res?.headers.get('retry-after') ?? /retry in ([\d.]+)s/i.exec(detail)?.[1]) * 1000;
    await sleep(Math.min(wait || 2 ** attempt * 1500, 60_000));
  }
}

/** Any OpenAI-compatible endpoint: Gemini, Groq, OpenRouter. */
export const openAiCompatible: Llm = async (messages, tools, onText) => {
  if (!config.llm.apiKey || !config.llm.model) throw new AppError('LLM_NOT_CONFIGURED', 'Set LLM_API_KEY and LLM_MODEL to chat with Genie', 503);
  const res = await post({ model: config.llm.model, messages, tools, stream: true, stream_options: { include_usage: true }, temperature: 0.2 });
  let text = '', buffer = '', finish: string | undefined;
  const usage: Usage = { input: 0, output: 0 };
  const calls: ToolCall[] = [];
  const decoder = new TextDecoder();
  const handle = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const j = JSON.parse(data);
    if (j.usage) { usage.input = j.usage.prompt_tokens ?? 0; usage.output = Math.max(j.usage.completion_tokens ?? 0, (j.usage.total_tokens ?? 0) - usage.input); }
    finish = j.choices?.[0]?.finish_reason ?? finish;
    const delta = j.choices?.[0]?.delta;
    if (delta?.content) { text += delta.content; onText(delta.content); }
    for (const t of delta?.tool_calls ?? []) {
      // Some providers omit the index and send each call whole, others stream argument fragments by index.
      const at = t.index ?? (t.id ? calls.length : Math.max(0, calls.length - 1));
      const c = (calls[at] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (t.id) c.id = t.id;
      if (t.function?.name) c.function.name = t.function.name;
      if (t.function?.arguments) c.function.arguments += t.function.arguments;
      if (t.extra_content) c.extra_content = t.extra_content; // Gemini thought signature: must be sent back unchanged
    }
  };
  try {
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop()!;
      lines.forEach(l => handle(l.trim()));
    }
    handle(buffer.trim());
  } catch (e) { console.error('LLM stream broke', (e as Error).message); finish = undefined; }
  const toolCalls = calls.filter(c => c?.function.name).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  return { text, toolCalls, usage, cutOff: !finish || finish === 'length' };
};
