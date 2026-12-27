export interface Me { id: string; name: string; email: string | null; city: string; address: string; lat: number; lng: number; diet: string; allergens: string[]; budget: number }
interface Item { dish_id: string; name: string; quantity: number; line_total: number; veg_type: string }
export interface Cart { restaurant: { id: string; name: string } | null; items: Item[]; friends?: { friend: string; items: Item[] }[]; limits: { max_total: number | null }; total: number; eta_minutes: number | null; delivery_address: string; warnings: string[] }
export interface Order { order_id: string; status: string; restaurant: string; total: number; eta_minutes: number; can_cancel: boolean; items: { name: string; quantity: number }[] }
export interface Group { code: string; state: 'open' | 'ordered'; order_id: string | null; friends: { id: string; name: string; label: string; diet: string; allergens: string[]; items: Item[]; total: number }[]; your_total: number; total: number }
export const LABEL: Record<string, string> = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

export async function api<T = any>(path: string, method = 'GET', body?: unknown, friendKey?: string): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(friendKey ? { 'x-friend-key': friendKey } : {}) }, body: body ? JSON.stringify(body) : undefined });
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
