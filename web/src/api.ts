export interface Me { id: string; name: string; email: string | null; city: string; address: string; lat: number; lng: number; diet: string; allergens: string[]; budget: number }
export interface Cart { restaurant: { id: string; name: string } | null; items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string }[]; total: number; eta_minutes: number | null; delivery_address: string; warnings: string[] }
export interface Order { order_id: string; status: string; restaurant: string; total: number; eta_minutes: number; can_cancel: boolean; items: { name: string; quantity: number }[] }

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error?.message ?? 'Request failed'), { status: r.status });
  return j;
}

export async function chat(message: string, conversationId: string | undefined, on: (e: any) => void) {
  const r = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, conversation_id: conversationId }) });
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error?.message ?? 'Genie is unavailable');
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  for (let buf = ''; ;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += value;
    const parts = buf.split('\n\n'); buf = parts.pop()!;
    for (const p of parts) if (p.startsWith('data:')) on(JSON.parse(p.slice(5)));
  }
}
