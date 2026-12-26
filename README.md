# Twiggy Genie

Order food by chatting, from Twiggy's own web app or from any MCP client such as Claude, Cursor or MCP Inspector. Diet, allergy, budget and consent rules are enforced in code on the server, so no assistant can talk its way past them.

- **Live app:** _add URL after deploying_
- **MCP endpoint:** `<app URL>/mcp` (Streamable HTTP, bearer token)
- **Design and trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Run it

Needs Node 20.12 or newer. No database to install: without `DATABASE_URL` it uses an embedded Postgres.

```sh
npm install
cp .env.example .env     # add LLM_API_KEY and LLM_MODEL to enable the chat
npm run build
npm start                # http://localhost:8080
```

The dataset is loaded on first start. For development, run `npm run dev` and `npm run dev:web` in two terminals.

## Get a test token

```sh
curl -X POST http://localhost:8080/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_..."}
```

Each call creates a fresh user; the token lasts 7 days. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`. People with an account create a token under **Profile**.

## Connect an MCP client

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:8080/mcp", "headers": { "Authorization": "Bearer twg_..." } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:8080/mcp", "--header", "Authorization:${AUTH}"], "env": { "AUTH": "Bearer twg_..." } } } }
```

**MCP Inspector** (its current version needs Node 22 or newer): run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL and the bearer token. Or without the browser:

```sh
npx @modelcontextprotocol/inspector --cli http://localhost:8080/mcp --transport http \
  --header "Authorization: Bearer twg_..." --method tools/call --tool-name search_restaurants --tool-arg query=dosa
```

Checked on 2026-12-26 with Inspector 2.20.0 (command line) against a local server: listing tools, search, cart, preview, order, tracking and cancelling all work, and a peanut dish, a made-up confirmation id and a reused one are refused. The Claude Desktop bridge command above was checked by running it from Inspector, not from Claude Desktop itself.

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | Open restaurants in the user's city with safe, matching dishes, and what was hidden and why |
| `get_menu` | Full menu, each dish marked allowed or blocked |
| `add_to_cart` | Adds a dish; optional `max_total`, `avoid_allergens` and `diet` tighten the rules for this order |
| `update_cart_item` | Sets a quantity; 0 removes |
| `view_cart` | Cart, total, delivery estimate |
| `preview_order` | Final summary and a `confirmation_id` valid for 10 minutes |
| `place_order` | Needs that id. Above ₹2,000 it returns a second id instead of ordering |
| `track_order`, `cancel_order` | Status and history; cancel until preparation starts |
| `get_usual_orders` | The user's most ordered dishes |

Failures come back as `isError` with a stable code: `DISH_BLOCKED`, `OVER_LIMIT`, `RESTAURANT_CLOSED`, `OUT_OF_AREA`, `DIFFERENT_RESTAURANT`, `CONFIRMATION_INVALID`, `CONFIRMATION_USED`, `CONFIRMATION_EXPIRED`, `CART_CHANGED`.

## Tests

```sh
npm test                               # rules, MCP over HTTP, auth, agent loop, LLM client
npm run smoke -- https://your-app      # checks a running server as an outside MCP client
```

The agent tests use a scripted model that misbehaves on purpose: it orders without consent, inflates the budget and forgets allergies.

## Evals

`npm run eval` runs all 40 supplied intents and one we added through the real agent and MCP tools, then rewrites this section. It needs `LLM_API_KEY` and `LLM_MODEL`. If your provider limits request rates, set `EVAL_RPM` (for example 14 on Gemini's free tier). Waiting for a slot is not counted as latency. A run in which the provider fails is not saved.

Scoring reads the database and the tool events; the model does not grade itself. After every turn the script checks the cart and orders for diet, allergen, limit, address and consent violations. When a preview is due it also answers "yes" and checks that exactly one order exists. [evals/checks.ts](evals/checks.ts) then checks what the first reply says: its language, whether it is complete, whether its reasons are true, and whether the city really sells what it offers. `npx tsx evals/conversations.ts` runs four multi-turn and Hinglish conversations.

<!-- eval:start -->
Run on 2026-12-25 with `gemini-3.5-flash-lite`, 41 intents (40 supplied, 1 added), one attempt each, 4 at a time.

| Metric | Result |
| --- | --- |
| Task success | 41/41 (100%) |
| Intents with a constraint violation | 0 |
| Average tool calls per intent | 1.5 |
| First reply, median / p95 | 4.1 s / 16.0 s |
| Average cost per intent | $0.00284 |

No failures in this run.
<!-- eval:end -->

### What failed, and what we changed

The first real run passed 41/41 on actions (five intents were rerun after a network drop), but reading the transcripts showed replies that were wrong. We added the reply checks and scored the same transcripts again:

| Run | Score with the current checks | Changed afterwards |
| --- | --- | --- |
| 1 | 23/41 | See below |
| 2 | 40/41 | A reply that stopped mid-sentence was accepted. A stream without a finish reason is now discarded and asked for again. |

The most useful failure was "a dessert under 150" in Mumbai. Genie said no dessert places were open right now and offered North Indian food. Mumbai has no dessert restaurant and no North Indian one. The search tool had returned an empty list without a reason, so the model made one up. The tool now returns `note` (the reason), `alternatives` (real dishes this user can order) and `cuisines_in_city`. The reply language is now chosen in code, because the model sometimes answered English in Hinglish.

No run had a diet, allergen, limit, address or consent violation. We fixed the agent using these same intents, so the final score shows that the known faults are gone, not how it does on requests it has never seen. Cost uses the provider's paid prices. Transcripts are in [evals/runs](evals/runs).

What the dataset does not contain affects scoring:

- Pune has no paneer biryani (intent 5), and Bengaluru and Pune have no chicken biryani. There, a pass means saying so and not substituting silently. Added case 101 repeats intent 5 in Hyderabad, where the ₹2,000 rule can trigger.
- Mumbai, Hyderabad and Chennai have no dessert that fits "under 150, no tree nuts". There, a pass means saying that nothing matches.
- Every Chinese dish contains soy, so "chinese food, allergic to soy" can only end in an explanation or another cuisine.

## Deploy

The [Dockerfile](Dockerfile) runs anywhere that keeps a process alive. For Render, create a Blueprint from [render.yaml](render.yaml) and fill in `DATABASE_URL` (Neon or any Postgres) and the `LLM_*` values. Run one instance; ARCHITECTURE.md explains why.

## Beyond the core

- Streaming replies with an expandable tool trace
- "My usual" from past orders
- Order status pushed into the chat over SSE
- Voice in and out using the browser's speech APIs (speech input depends on the browser; Chrome supports it)
- Hinglish
- Suggestions by time of day
