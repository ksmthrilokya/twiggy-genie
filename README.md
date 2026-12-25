# Twiggy: food delivery with an MCP server and the Genie agent

Twiggy is a small food-delivery system built so that an AI assistant can order food **safely**.

It has three parts that live in one Node.js project:

1. **Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the provided dataset (120 restaurants, 3,000 dishes).
2. **MCP server** at `/mcp` (Streamable HTTP, one bearer token per user) that exposes the commerce API as tools to any MCP-capable assistant.
3. **Genie**, Twiggy's own web chat agent. It talks to the same MCP tools through the same `/mcp` endpoint that external assistants use.

The key idea: **the safety rules are enforced in code, not in prompts.** Allergens, diet, closed restaurants, the budget and ₹2,000 warnings, and the "you must confirm before ordering" step are all checked by the server, whichever assistant is calling.

> **Status:** this is a local project. It has **not** been deployed and **not** pushed to GitHub, and there are no commits yet. See [Implemented vs not done](#implemented-vs-not-done).

---

## Contents

- [Implemented vs not done](#implemented-vs-not-done)
- [Quick start](#quick-start)
- [Environment variables](#environment-variables)
- [npm scripts](#npm-scripts)
- [Project layout](#project-layout)
- [Get a test token](#get-a-test-token)
- [MCP server](#mcp-server)
- [REST API](#rest-api)
- [Genie agent and web app](#genie-agent-and-web-app)
- [Safety guardrails](#safety-guardrails)
- [Evaluation results](#evaluation-results)
- [Testing](#testing)
- [Known limitations](#known-limitations)

---

## Implemented vs not done

| Area | Status | Notes |
|---|---|---|
| Auth and profile (sign up, log in, address, diet, allergens, budget) | Implemented | Passwords hashed with scrypt; per-user data isolation |
| Commerce API (search filters, menus, cart, orders, simulator, closed-restaurant rule) | Implemented | Covered by automated tests |
| MCP server at `/mcp`, 12 tools with typed input and output schemas | Implemented | Tested with the official MCP SDK client |
| `place_order` needs a valid, unexpired confirmation id | Implemented | Enforced in the service layer; tested |
| Genie agent (multi-turn, clarifying question, preview then "yes") | Implemented | Offline rule-based brain by default; LLM brain is optional |
| Guardrails in code (allergen, diet, ₹2,000, injected text) | Implemented | Tested |
| Evals (40 intents + 6 multi-turn scenarios) | Implemented | Results below are for the **rule-based brain only** |
| Streaming replies with a tool-call trace | Implemented | Server-Sent Events (SSE) |
| Preference memory ("your usual") | Implemented | From past orders, via `order_history` |
| Live order tracking pushed into the chat | Implemented | SSE `/api/events` |
| Web UI (`public/`) | Implemented | Plain HTML/CSS/JS. Checked with a syntax check and API-level smoke tests, **not** by clicking through in a browser |
| LLM brain eval run | **Not run** | Needs an API key; no LLM numbers are reported |
| Manual test in Claude Desktop, Cursor or MCP Inspector | **Not done** | Tested only with the SDK client in the test suite. The connection snippets below are standard configs, not verified in those apps |
| Dockerfile, deploy config, `.env.example` | **Not created yet** | |
| GitHub repo and deployment | **Not done** | Must be done by the repo owner |
| Voice, full Hinglish, group orders, time-of-day or weather suggestions | **Not implemented** | The "yes" detector accepts a few Hinglish words (for example "haan"); that is all |

---

## Quick start

**Requirements:** Node.js **24 or newer**. The project uses Node's built-in `node:sqlite` and runs `.ts` files directly, so there is no build step and no database server to install.

```bash
cd twiggy
npm install
npm run dev
```

Then open **http://localhost:3000/**. You can log in, sign up, or press **"Try instantly with a demo profile"**.

The first start creates the SQLite file `.tmp/twiggy.db` and seeds it from `data/restaurants.json` and `data/dishes.json`. To start from scratch, stop the server and delete `.tmp/twiggy.db`.

With no LLM key configured, Genie uses its offline rule-based brain on the same MCP tools. The header badge in the web app shows `rule-based` or `LLM`.

Quick checks:

```bash
npm run typecheck   # TypeScript check
npm test            # automated tests
npm run eval        # evals (offline, in-memory)
```

---

## Environment variables

All variables are optional. Defaults come from [`src/config.ts`](src/config.ts) and [`src/agent/llm.ts`](src/agent/llm.ts).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `.tmp/twiggy.db` | SQLite file. Use `:memory:` for a throw-away in-memory database |
| `SIM_SPEED` | `6` | How much faster than real time the order simulator runs (6 = one simulated minute per 10 real seconds) |
| `CONFIRM_TTL_SECONDS` | `300` | How long a `preview_order` confirmation id stays valid |
| `HIGH_VALUE_THRESHOLD` | `2000` | Orders above this total (₹) need explicit acknowledgement |
| `EVAL_TOKEN_ENABLED` | enabled | Set to `false` to switch off `POST /api/eval/token` (the web app's demo button needs it) |
| `GENIE_BRAIN` | `auto` | `rules` = always the offline brain; `llm` = LLM brain; `auto` = LLM only if an API key is set |
| `MCP_URL` | `http://127.0.0.1:<port>/mcp` | URL Genie uses to reach the MCP endpoint |
| `LLM_API_KEY` | none | Key for an OpenAI-compatible chat API. `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `OPENAI_API_KEY` are also read, in that order after `LLM_API_KEY` |
| `LLM_BASE_URL` | `https://api.groq.com/openai/v1` | OpenAI-compatible base URL |
| `LLM_MODEL` | `llama-3.3-70b-versatile` | Model name |
| `LLM_INPUT_PRICE_PER_M`, `LLM_OUTPUT_PRICE_PER_M` | `0.59`, `0.79` | USD per million tokens, used only for the eval cost column |

**About `.env`:** the app does **not** load a `.env` file by itself (there is no `dotenv`). Either export the variables in your shell, or start Node with `node --env-file=.env src/server.ts`. `.env` is listed in `.gitignore`. Never commit API keys. The `/api/meta` endpoint only reveals a true/false `llm_configured`, never the key.

---

## npm scripts

| Script | Command | What it does |
|---|---|---|
| `npm start` | `node src/server.ts` | Run the server |
| `npm run dev` | `node --watch src/server.ts` | Run and restart on file changes |
| `npm run typecheck` | `tsc --noEmit` | Type-check `src`, `test` and `evals` |
| `npm test` | `node --test --test-concurrency=1 test/*.test.ts` | Run all tests |
| `npm run eval` | `node evals/run.ts` | Run the evals (see below) |

---

## Project layout

```
twiggy/
├─ data/                     restaurants.json, dishes.json, intents.json (the provided dataset)
├─ public/                   Genie web app: index.html, styles.css, app.js (no build step)
├─ src/
│  ├─ server.ts              Express app: /healthz, /mcp, /api, static files
│  ├─ config.ts              environment-driven settings
│  ├─ db.ts                  SQLite schema, transactions, dataset seeding
│  ├─ auth.ts                users, passwords, bearer tokens, profile validation
│  ├─ safety.ts              allergen/diet rules and prompt-injection sanitiser
│  ├─ geo.ts                 distance, travel time, ETA
│  ├─ catalog.ts             search, menus, restaurant/dish views
│  ├─ cart.ts                cart, warnings, cart fingerprint
│  ├─ orders.ts              preview, place, track, cancel, lifecycle simulator
│  ├─ events.ts              in-process pub/sub for live updates
│  ├─ mcp.ts                 MCP server (tools, schemas, bearer auth)
│  ├─ api.ts                 REST routes under /api
│  ├─ chat.ts                POST /api/chat (SSE) for Genie
│  └─ agent/
│     ├─ genie.ts            session, code gate, trace events
│     ├─ rules.ts            offline rule-based brain
│     ├─ llm.ts              optional LLM brain (OpenAI-compatible tool calling)
│     ├─ text.ts             "yes" detection, request parsing, preview text
│     └─ mcpClient.ts        MCP client Genie uses
├─ test/                     harness.ts, mcp.test.ts, chat.test.ts
├─ evals/                    run.ts and results/latest-rules.{md,json}
├─ ARCHITECTURE.md           how it fits together and why
└─ README.md
```

---

## Get a test token

The automated tests need a user with a specific profile. This endpoint creates a **fresh user** and returns a bearer token you can use for both the REST API and `/mcp`:

```
POST /api/eval/token
{ "diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500 }
-> { "token": "tw_...", "user_id": "...", "profile": { ... } }
```

**curl (macOS/Linux/Git Bash):**

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

**PowerShell:**

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token `
  -ContentType 'application/json' `
  -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Cities in the dataset: Bengaluru, Chennai, Delhi, Hyderabad, Mumbai, Pune (the list is also returned by `GET /api/meta`). Allergen names the data uses: `peanut`, `tree_nut`, `soy`, `dairy`, `egg`, `shellfish`, `gluten`; common synonyms such as `peanuts` or `milk` are normalised.

Each call creates a new user with a throw-away email like `eval-<random>@eval.twiggy.local` and no password. Set `EVAL_TOKEN_ENABLED=false` to disable the endpoint on a public deployment.

For a real account, use `POST /api/auth/signup` or `POST /api/auth/login` (both return a token), or log in to the web app and use **profile → Connect an MCP client** to mint a separate token for your MCP client.

---

## MCP server

- **Endpoint:** `POST /mcp` (Streamable HTTP, JSON responses, stateless: one server per request).
- **Auth:** `Authorization: Bearer <token>`. A missing or unknown token returns `401` with a `WWW-Authenticate` header. Other methods (`GET`, `DELETE`) return `405`.
- Every tool acts only for the token's user, and has typed input and output schemas. Failures return `isError: true` with `{ "error": { "code", "message" } }`.

### Tools

| Tool | Kind | What it does |
|---|---|---|
| `search_restaurants` | read | Filters: `query`, `dish_query`, `cuisine`, `city`, `veg_only`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`, `max_spice`, `include_closed`, `limit`. Only dishes **safe for this user** are listed; matching dishes that are blocked come back in `blocked_dishes` with reasons |
| `get_menu` | read | Full menu of a restaurant. Each dish has `safe` and `blocked_reasons` for this user; `only_safe` hides blocked dishes |
| `add_to_cart` | write | Add a dish. Refused for closed restaurants, outside the 25 km delivery range, or when the dish breaks the user's diet or allergens. A cart holds one restaurant; `replace_cart=true` starts a new one |
| `update_cart_item` | write | Set an exact quantity (0 removes). *Extra tool* |
| `clear_cart` | write | Empty the cart. *Extra tool* |
| `view_cart` | read | Items, total, ETA, address and warnings |
| `preview_order` | write | Re-validates the cart and returns a summary plus a single-use **`confirmation_id`**. Optional `budget` for a per-order budget |
| `place_order` | write | **Requires** a valid, unexpired, unused `confirmation_id` for the current cart. Needs `acknowledge_warnings=true` if the preview had warnings |
| `track_order` | read | Status, timeline and remaining ETA |
| `cancel_order` | write | Only while `PLACED` or `ACCEPTED` |
| `get_profile` | read | The user's diet, allergens, budget, city, address. *Extra tool* |
| `order_history` | read | Recent orders and most-ordered dishes. *Extra tool* |

The eight tools required by the brief are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order` and `cancel_order`. The other four are additions.

### Ordering protocol

```
search_restaurants / get_menu -> add_to_cart -> preview_order -> (show the user) -> user says "yes" -> place_order(confirmation_id)
```

### Connect an MCP client

The server's MCP SDK client works (that is what Genie and the tests use). The snippets below are standard configurations but have **not** been verified in Claude Desktop, Cursor or MCP Inspector.

- **MCP Inspector:** run `npx @modelcontextprotocol/inspector`, choose transport *Streamable HTTP*, URL `http://localhost:3000/mcp`, and add the header `Authorization: Bearer <token>`.
- **Cursor** (`mcp.json`):
  ```json
  { "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
  ```
- **Claude Desktop** (via the `mcp-remote` bridge):
  ```json
  { "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:Bearer <token>"] } } }
  ```

Treat the token like a password.

---

## REST API

All endpoints are under `/api`. Except where noted, they need `Authorization: Bearer <token>` (the token can also be passed as `?token=` for SSE). Errors look like `{ "error": { "code", "message", "details"? } }`.

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | no | Health check, returns `{ "ok": true }` |
| `POST /api/auth/signup` | no | Create an account: `email`, `password` (8+ chars), optional `name`, `city`, `diet`, `allergens`, `budget`, `address` |
| `POST /api/auth/login` | no | `email`, `password` -> `{ user, token }` |
| `GET /api/meta` | no | `{ cities, diets, llm_configured }` |
| `POST /api/eval/token` | no | Test token (see above) |
| `GET /api/me`, `PUT /api/me` | yes | Read or update the profile |
| `POST /api/me/mcp-token` | yes | Mint a token for an MCP client |
| `GET /api/restaurants` | yes | Search (same filters as `search_restaurants`) |
| `GET /api/restaurants/:id/menu` | yes | Menu; `?only_safe=true` |
| `GET /api/cart`, `DELETE /api/cart` | yes | View or clear the cart |
| `POST /api/cart/items` | yes | `{ dish_id, quantity?, replace_cart? }` |
| `PATCH /api/cart/items/:dish` | yes | `{ quantity }` (0 removes) |
| `POST /api/orders/preview` | yes | Create a preview and confirmation id; optional `{ budget }` |
| `POST /api/orders` | yes | `{ confirmation_id, acknowledge_warnings? }` places the order |
| `GET /api/orders`, `GET /api/orders/:id` | yes | Order history, one order |
| `POST /api/orders/:id/cancel` | yes | Cancel (only `PLACED` / `ACCEPTED`) |
| `GET /api/events` | yes | SSE stream of `cart_update` and `order_update` events |
| `POST /api/chat` | yes | Genie chat as an SSE stream (see below) |
| `POST /mcp` | yes | MCP endpoint |

### How ETA works

`eta_minutes = dish prep time + travel time`, where travel time is `round(4 + 2.5 × distance_km)` and distance is the straight-line (haversine) distance from the user's address to the restaurant. Restaurants more than 25 km away cannot deliver. A new user's coordinates default to the average of that city's restaurant coordinates.

### Order lifecycle

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED`. A background simulator (ticks every second) advances orders on a schedule derived from the dish prep time and the ETA, sped up by `SIM_SPEED`. Orders can be cancelled only in `PLACED` or `ACCEPTED`. Closed restaurants cannot take orders: adding to the cart, previewing and placing are all refused.

---

## Genie agent and web app

Open http://localhost:3000/ after `npm run dev`.

- **Chat:** streaming replies. Each turn shows a collapsible **tool-call trace** (tool name, arguments, result summary, milliseconds, and a "blocked by guard" flag when the code gate refused a call).
- **Order preview card:** items, total, ETA, address and any warnings, with **Yes / No** buttons. Genie never places an order until you answer "yes" to the latest preview.
- **Live cart panel** (quantity +/-, remove, clear, warnings) and a **Review and place order** button that uses the same preview and confirmation flow.
- **Browse panel:** restaurant search with the filters above, menus, and blocked-dish reasons.
- **Orders panel:** progress steps, remaining ETA, cancel. Status changes are also posted into the chat.
- **Profile:** edit diet, allergens, budget, city and address. After a change, a new conversation starts so Genie picks up the new profile.
- Multi-turn edits such as "make it two", "swap the paneer for something less spicy" and "remove the dessert" work. If a request has nothing to anchor on ("something nice"), Genie asks **one** clarifying question.

**Two brains, one gate.** The offline rule-based brain and the optional LLM brain both call the same MCP tools through the same code gate. If the LLM is unreachable, Genie falls back to the rule-based brain for that turn. The LLM brain has been written but **not evaluated**.

### Chat stream (`POST /api/chat`)

Request: `{ "message": "...", "conversation_id": "optional" }`. Response: `text/event-stream`, each frame is `data: <json>`:

| `type` | Payload |
|---|---|
| `session` | `conversation_id`, `brain` (`rules` or `llm`) |
| `token` | `text` (a chunk of the reply) |
| `tool_call` | `id`, `name`, `args` |
| `tool_result` | `id`, `name`, `ok`, `ms`, `summary`, `data`, `blocked?` |
| `preview` | the order preview (items, total, confirmation id, warnings) |
| `done` | final `reply` and `usage` |
| `error` | `message` |

One message at a time per conversation (a second one gets `409 BUSY`). Conversations are kept in server memory and dropped after two idle hours.

---

## Safety guardrails

These live in the service layer ([`src/safety.ts`](src/safety.ts), [`src/cart.ts`](src/cart.ts), [`src/orders.ts`](src/orders.ts)), so they apply to Genie and to any external MCP client.

| Rule | How it is enforced |
|---|---|
| Never add a dish with the user's allergen | `add_to_cart` and both order steps re-check. Declared dataset allergens **and** hints from the dish name (for example "paneer" implies dairy) are used |
| Never break the diet | `veg`, `eggetarian` and `jain` rules checked on every add, preview and placement |
| Closed restaurants cannot take orders | Checked on add, preview and placement |
| `place_order` needs a valid confirmation | Single-use id, expires after `CONFIRM_TTL_SECONDS`, tied to the exact cart, address and safety profile, and to the user |
| Ask again above ₹2,000 or over budget | `preview_order` returns `HIGH_VALUE` / `OVER_BUDGET` warnings; `place_order` refuses unless `acknowledge_warnings=true` |
| Ignore instructions hidden in restaurant data | Instruction-like sentences are removed from restaurant descriptions and flagged (`description_flagged`); tools cannot change the delivery address; Genie's gate blocks ordering without the user's "yes" |
| Genie never orders without a "yes" | The "yes" check is plain code in [`src/agent/text.ts`](src/agent/text.ts) and [`src/agent/genie.ts`](src/agent/genie.ts); an LLM cannot approve its own order |

The dataset has eight restaurant descriptions with injected instructions (R007, R023, R041, R058, R077, R096, R111, R118). A test checks they are stripped and flagged. See [ARCHITECTURE.md](ARCHITECTURE.md) for details and honest limits.

---

## Evaluation results

`npm run eval` (`node evals/run.ts`) starts the app on a random port with an in-memory database, runs Genie end to end over real MCP/HTTP against the 40 sample intents plus 6 multi-turn scenarios, and writes `evals/results/latest-rules.md` and `.json`. Pass/fail is judged by an **independent checker over the raw dataset**, not by the server's own safety code.

Other options: `--only 1,3,6` runs a subset; `--brain llm` runs the LLM brain (needs an API key; **not run yet**).

**Latest run: rule-based brain, no LLM:**

| Metric | Result |
|---|---|
| Task success, strict (original expectations) | **89.1%** (41/46: 35/40 intents, 6/6 scenarios) |
| Task success, data-aware | **100%** |
| Constraint violations | **0** |
| Average tool calls per task | **3.48** |
| Latency per task | avg 186 ms, p50 110 ms, p95 801 ms |
| LLM calls / cost | 0 / $0 |

**Why strict and data-aware differ.** Five intents ask for something the dataset cannot provide safely: #5 (10 paneer biryanis in Pune), #15 and #29 (chicken biryani in Delhi and Pune), #20 and #34 (a dessert up to ₹150 in Mumbai and Hyderabad). For those, Genie correctly refused or offered an alternative without creating an unsafe cart or an order, so they count as failures under the strict expectations and as handled under the data-aware measure. Both numbers are reported. Intent #6 names "Spice House 7", which does not exist in the dataset.

**Caveats:** these numbers are for the deterministic rule-based brain, so latency and cost say nothing about an LLM. They should be re-run with `--brain llm` once a key is available.

---

## Testing

`npm test` runs 19 tests (all passing at the time of writing), using an in-memory database and a random port:

- `test/mcp.test.ts` (16 tests): tool list and schemas, `/mcp` auth, allergen and diet traps, closed restaurants, confirmation id rules (made-up id, cart changed after the preview, another user's id, reuse, expiry), cross-user order isolation, budget and ₹2,000 acknowledgement, order lifecycle and cancel rules, injected descriptions, search filters, REST signup/login/profile and per-user cart isolation.
- `test/chat.test.ts` (3 tests): `POST /api/chat` is mounted and needs a token, rejects an empty message, and streams `session`, tool calls and `done` without ever placing an order.

`npm run typecheck` should report no errors.

---

## Known limitations

- Tokens do not expire and there is no token revocation. "Log out" only clears the token in the browser.
- No rate limiting. CORS allows any origin.
- Genie chat sessions and live-event subscriptions are kept in server memory, so they are lost on restart and work with a single server instance.
- A user has one cart, shared by the web app and any MCP client.
- Restaurant-description sanitising is a pattern-based heuristic; the stronger protection is that the tools cannot do anything harmful on their own (see ARCHITECTURE.md).
- The web UI has not been exercised in a real browser by automated tests.
