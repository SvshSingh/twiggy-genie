# Architecture

```
Claude / Cursor / Inspector ──HTTP + bearer──► /mcp ──┐
                                                      ├─► MCP tools ─┐
Browser ──► /api/chat ──► Genie agent ──in-memory MCP─┘              ├─► services ─► Postgres
   ▲  └───► /api/* (REST) ───────────────────────────────────────────┘      │
   └─────── /api/events (SSE) ◄──────────── order simulator ◄───────────────┘
```

One Node process. The MCP tools and the REST API are thin wrappers over the same functions in `cart.ts`, `catalogue.ts` and `orders.ts`, so a rule written once applies on every route. Genie is an ordinary MCP client: it lists and calls the same tools as Claude, over an in-memory transport.

| File | Responsibility |
| --- | --- |
| `src/domain.ts` | Pure rules: diet, allergens, travel time, safe text |
| `src/cart.ts`, `src/orders.ts` | Cart, confirmation, order lifecycle, simulator |
| `src/catalogue.ts` | Search and menus |
| `src/group.ts` | Group orders: invite, friends' dishes, who owes what |
| `src/mcp.ts` | Tool schemas and error mapping |
| `src/genie/rules.ts` | What counts as a yes; limits read from the user's words |
| `src/genie/agent.ts` | Prompt, tool loop, consent gate |
| `src/genie/history.ts`, `src/suggest.ts` | Saved chat for a reload; opening suggestions |
| `src/app.ts` | HTTP, auth, SSE, `/mcp` |

## Why the confirmation id lives in code

A prompt is a request; a database row is a fact. `preview_order` stores a random id with the user, a hash of the cart (dishes, quantities, prices, address, limit) and an expiry. `place_order` succeeds only if the row exists, belongs to this user, is unused and unexpired, and the hash still matches. It then repeats every diet, allergen and opening check. The cart row is locked for the whole transaction and `orders.confirmation_id` is unique, so a double click cannot order twice.

Above ₹2,000 the first valid id buys only a second id, and the second one places the order.

**What this cannot prove.** The server knows that a preview happened, not that a human read it. An outside assistant could preview and place in one breath. Tool descriptions and annotations tell clients to ask first, and most ask before running a destructive tool. In Genie we control the client, so we close the gap: `place_order` is refused unless the preview came from an earlier turn and the user's current message is a plain yes. "Yes but make it two" is an edit, not consent.

Two more rules protect the user's yes. If the cart is unchanged after a plain yes, a repeated `preview_order` is refused, because a new preview would cancel the one they agreed to. And if a reply says an order was placed when none was, code replaces it with what is true.

## Guardrails

- **Diet and allergens.** `blockReasons()` is the only place that decides. It runs in search, menu, add, preview and place.
- **Limits stated in chat.** "Under 300, no peanuts" is read from the user's words by code and attached to tool calls. If the model forgets it or passes a larger number, the user's words win. Allergies add up, and a stated diet can only be stricter than the profile.
- **Usual budget.** It is a default, not a hard limit: going over it produces a warning. A limit stated for an order is hard.
- **Injected descriptions.** Eight restaurants carry instructions in their description. Filters can be evaded, so descriptions never leave the server; tools describe a restaurant from its cuisine and city. Names are stripped of markup. No tool accepts an address, so "deliver to 221B Baker Street" has nothing to act on.
- **Unknown allergens.** Menus list seven allergens. Any other is kept on the profile and shown as a warning that Twiggy cannot check it.

## Ask or act

Genie acts when the message gives something to search for: a dish, cuisine, meal type, restaurant or limit. It asks one question when there is nothing to search for ("something nice") or the message points at something missing ("make it two" with an empty cart). To make that decision on facts, every turn includes the current cart, the stated limits and whether a preview is waiting.

## Group orders

The host's cart stays the only cart. Friends' dishes are stored beside it and join it in `loadCart()`, so the total, the limit, the ₹2,000 rule and the confirmation hash cover everyone without a second ordering path.

- **Safety is per person.** A friend's dish is checked against that friend's diet and allergies, when it is added and again at preview and order. If it contains something the host avoids, the host gets a warning, because the food arrives together.
- **A yes covers only what was shown.** If a friend changes a dish after the preview, the hash no longer matches and the host is asked again. Friends write under the host's cart lock, so nothing slips in while an order is being placed.
- **Friends are untrusted.** The invite code is 128 random bits. Joining returns a private key, stored hashed, that edits only that friend's dishes. Friends never see the host's address, email, diet or allergies.
- **Names stay away from the model.** A friend could type an instruction as their name, so tool results say "Friend 1" and only the web page shows the real name.
- An invite stops working after six hours, or when the order is placed or the host ends it. Once friends have chosen dishes, the restaurant cannot change.

## Delivery time and money

- ETA = slowest dish + travel. Travel = straight-line distance × 1.3 at 25 km/h, rounded up. Without a shared location, the user is at the city centre.
- Totals are item prices only. The dataset has no fees or taxes, so none are invented.
- `is_open` decides whether a restaurant takes orders, as the dataset README states. `open_hours` is shown but not enforced.
- Restaurants deliver only within their own city.

## Orders

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, one step every `SIM_STEP_SECONDS`. The next step's time is stored on the order, so a restart resumes correctly. The simulator sleeps until the next order is due, which lets a serverless Postgres suspend when idle. Every status change is a conditional update, so cancelling cannot race the kitchen.

## Security

Passwords use scrypt. Session and MCP tokens are 256-bit random values stored only as SHA-256 hashes. The web session is an HttpOnly, SameSite cookie. Every query is scoped by user id, and another user's order looks the same as a missing one. `/api/eval/token` is public because the brief requires it; turn it off with `EVAL_TOKEN_ENABLED=false`.

## Limits

- **One instance.** SSE fan-out, rate limits and the one-message-at-a-time lock are in memory. More instances would need Postgres `LISTEN/NOTIFY` or Redis. Orders and confirmations are already safe across instances.
- **Bearer tokens, not OAuth.** Clients that accept only OAuth need a bridge such as `mcp-remote`.
- **Search is word matching.** It handles plurals but not typos or synonyms; the model covers most of that.
- **The consent check is a word list** in English and Hinglish. An unusual yes makes Genie ask again, which is the safe direction to fail.
