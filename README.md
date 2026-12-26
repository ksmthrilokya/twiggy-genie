# Twiggy: food delivery with an MCP server and the Genie agent

Twiggy is a small food-delivery system built so that an AI assistant can order food **safely**.

It has three parts that live in one Node.js project:

1. **Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the provided dataset (120 restaurants, 3,000 dishes).
2. **MCP server** at `/mcp` (Streamable HTTP, one bearer token per user) that exposes the commerce API as tools to any MCP-capable assistant.
3. **Genie**, Twiggy's own web chat agent. It talks to the same MCP tools through the same `/mcp` endpoint that external assistants use.

The key idea: **the safety rules are enforced in code, not in prompts.** Allergens, diet, closed restaurants, the budget and â‚¹2,000 warnings, and the "you must confirm before ordering" step are all checked by the server, whichever assistant is calling.

> **Status:** The project is maintained in a public GitHub repository. The application runs locally and has not yet been deployed.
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
| Guardrails in code (allergen, diet, â‚¹2,000, injected text) | Implemented | Tested |
| Evals (40 intents + 6 multi-turn scenarios) | Implemented | Results below are for the **rule-based brain only** |
| Streaming replies with a tool-call trace | Implemented | Server-Sent Events (SSE) |
| Preference memory ("your usual") | Implemented | From past orders, via `order_history` |
| Live order tracking pushed into the chat | Implemented | SSE `/api/events` |
| Web UI (`public/`) | Implemented | Plain HTML/CSS/JS. Opened and basic user flows manually tested; comprehensive automated browser testing has not been performed |
| LLM brain eval run | **Not run** | Needs an API key; no LLM numbers are reported |
| Manual test in Claude Desktop, Cursor or MCP Inspector | **Not done** | Tested with the SDK client in the test suite. The connection snippets below are standard configs, not verified in those apps |
| Dockerfile, deploy config, `.env.example` | **Completed** | Added and committed to the public repository |
| GitHub repository | **Completed** | Public repository: https://github.com/ksmthrilokya/twiggy-genie |
| Live deployment | **Completed** | Deployment and live URL :https://twiggy-genie-rlwa.onrender.com |
| Voice, full Hinglish, group orders, time-of-day or weather suggestions | **Not implemented** | The "yes" detector accepts a few Hinglish words (for example "haan"); that is all |

---

## Quick start

**Requirements:** Node.js **24 or newer**. The project uses Node's built-in `node:sqlite` and runs `.ts` files directly, so there is no build step and no separate database server to install.

```bash
git clone https://github.com/ksmthrilokya/twiggy-genie.git
cd twiggy-genie
npm install
npm run dev
```

Then open **http://localhost:3000/**. You can log in, sign up, or press **"Try instantly with a demo profile"**.

The first start creates the SQLite database file `.tmp/twiggy.db` and seeds it from `data/restaurants.json` and `data/dishes.json`.

To reset the local database, stop the server and delete `.tmp/twiggy.db`. **This permanently removes the local database contents**, including locally created accounts and orders. The application will recreate and seed the database on the next start.

With no LLM key configured, Genie uses its offline rule-based brain through the same MCP tools. The header badge in the web app shows `rule-based` or `LLM`.

Quick checks:

```bash
npm run typecheck   # TypeScript check
npm test            # automated tests
npm run eval        # evaluation (offline, in-memory)
```

---

## Environment variables

All variables are optional. Defaults come from [`src/config.ts`](src/config.ts) and [`src/agent/llm.ts`](src/agent/llm.ts).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `.tmp/twiggy.db` | SQLite database file. Use `:memory:` for a temporary in-memory database |
| `SIM_SPEED` | `6` | How much faster than real time the order simulator runs (6 = one simulated minute per 10 real seconds) |
| `CONFIRM_TTL_SECONDS` | `300` | How long a `preview_order` confirmation ID remains valid |
| `HIGH_VALUE_THRESHOLD` | `2000` | Orders above this total (â‚¹) need explicit acknowledgement |
| `EVAL_TOKEN_ENABLED` | enabled | Set to `false` to disable `POST /api/eval/token`. The web app's demo button uses this endpoint |
| `GENIE_BRAIN` | `auto` | `rules` = always use the offline brain; `llm` = use the LLM brain; `auto` = use the LLM only when an API key is configured |
| `MCP_URL` | `http://127.0.0.1:<port>/mcp` | URL Genie uses to reach the MCP endpoint |
| `LLM_API_KEY` | none | Key for an OpenAI-compatible chat API. `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `OPENAI_API_KEY` are also supported |
| `LLM_BASE_URL` | `https://api.groq.com/openai/v1` | OpenAI-compatible API base URL |
| `LLM_MODEL` | `llama-3.3-70b-versatile` | Model name |
| `LLM_INPUT_PRICE_PER_M`, `LLM_OUTPUT_PRICE_PER_M` | `0.59`, `0.79` | USD per million tokens, used only for the evaluation cost column |

**About `.env`:** The app does not load a `.env` file automatically (there is no `dotenv` dependency). Export variables in your shell or start Node with `node --env-file=.env src/server.ts`. `.env` is listed in `.gitignore`. Never commit API keys or other secrets. The `/api/meta` endpoint reveals only a true/false `llm_configured` value, never the key itself.

For production hosting, configure environment variables through the hosting platform's settings rather than committing a `.env` file.

---

## npm scripts

| Script | Command | What it does |
|---|---|---|
| `npm start` | `node src/server.ts` | Run the server |
| `npm run dev` | `node --watch src/server.ts` | Run and restart on file changes |
| `npm run typecheck` | `tsc --noEmit` | Type-check `src`, `test` and `evals` |
| `npm test` | `node --test --test-concurrency=1 test/*.test.ts` | Run all automated tests |
| `npm run eval` | `node evals/run.ts` | Run the evaluation suite |

---

## Project layout

```text
twiggy-genie/
â”œâ”€ data/                     restaurants.json, dishes.json, intents.json
â”œâ”€ public/                   Genie web app: index.html, styles.css, app.js
â”œâ”€ src/
â”‚  â”œâ”€ server.ts              Express app: /healthz, /mcp, /api, static files
â”‚  â”œâ”€ config.ts              Environment-driven settings
â”‚  â”œâ”€ db.ts                  SQLite schema, transactions, dataset seeding
â”‚  â”œâ”€ auth.ts                Users, passwords, bearer tokens, profile validation
â”‚  â”œâ”€ safety.ts              Allergen/diet rules and prompt-injection sanitiser
â”‚  â”œâ”€ geo.ts                 Distance, travel time, ETA
â”‚  â”œâ”€ catalog.ts             Search, menus, restaurant/dish views
â”‚  â”œâ”€ cart.ts                Cart, warnings, cart fingerprint
â”‚  â”œâ”€ orders.ts              Preview, place, track, cancel, lifecycle simulator
â”‚  â”œâ”€ events.ts              In-process pub/sub for live updates
â”‚  â”œâ”€ mcp.ts                 MCP server (tools, schemas, bearer auth)
â”‚  â”œâ”€ api.ts                 REST routes under /api
â”‚  â”œâ”€ chat.ts                POST /api/chat (SSE) for Genie
â”‚  â””â”€ agent/
â”‚     â”œâ”€ genie.ts            Session, code gate, trace events
â”‚     â”œâ”€ rules.ts             Offline rule-based brain
â”‚     â”œâ”€ llm.ts               Optional LLM brain (OpenAI-compatible tool calling)
â”‚     â”œâ”€ text.ts              "Yes" detection, request parsing, preview text
â”‚     â””â”€ mcpClient.ts         MCP client Genie uses
â”œâ”€ test/                     Automated tests
â”œâ”€ evals/                    Evaluation runner and results
â”œâ”€ ARCHITECTURE.md            System architecture and design decisions
â””â”€ README.md
```

---

## Get a test token

The automated tests and evaluation runner can create a user with a specific profile. This endpoint creates a **fresh user** and returns a bearer token usable with both the REST API and `/mcp`:

```http
POST /api/eval/token
Content-Type: application/json

{
  "diet": "veg",
  "allergens": ["peanut"],
  "city": "Bengaluru",
  "budget": 500
}
```

Example response:

```json
{
  "token": "tw_...",
  "user_id": "...",
  "profile": {}
}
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

Cities in the dataset: Bengaluru, Chennai, Delhi, Hyderabad, Mumbai and Pune. The list is also returned by `GET /api/meta`.

Allergen names used in the data include `peanut`, `tree_nut`, `soy`, `dairy`, `egg`, `shellfish` and `gluten`. Common synonyms such as `peanuts` and `milk` are normalised.

Each call creates a new user with a temporary email such as `eval-<random>@eval.twiggy.local` and no password. Set `EVAL_TOKEN_ENABLED=false` to disable this endpoint on a public deployment.

For a regular account, use `POST /api/auth/signup` or `POST /api/auth/login`. Both return a token. You can also log in to the web app and use **Profile â†’ Connect an MCP client** to create a separate token for an MCP client.

---

## MCP server

- **Endpoint:** `POST /mcp` (Streamable HTTP, JSON responses, stateless: one server per request).
- **Authentication:** `Authorization: Bearer <token>`. A missing or unknown token returns `401` with a `WWW-Authenticate` header. Other methods (`GET`, `DELETE`) return `405`.
- Every tool acts only for the authenticated user's account and has typed input and output schemas. Failures return `isError: true` with an error object containing a code and message.

### Tools

| Tool | Kind | What it does |
|---|---|---|
| `search_restaurants` | read | Filters by query, dish, cuisine, city, vegetarian preference, price, rating, ETA and spice level. Only dishes safe for the user are listed; blocked matches include reasons |
| `get_menu` | read | Full restaurant menu. Each dish includes safety information; `only_safe` hides blocked dishes |
| `add_to_cart` | write | Adds a dish. Refused for closed restaurants, outside the 25 km delivery range, or when the dish violates the user's diet or allergen restrictions |
| `update_cart_item` | write | Sets an exact quantity; zero removes the item |
| `clear_cart` | write | Empties the cart |
| `view_cart` | read | Returns items, total, ETA, address and warnings |
| `preview_order` | write | Re-validates the cart and returns a summary and single-use `confirmation_id`; supports an optional per-order budget |
| `place_order` | write | Requires a valid, unexpired and unused `confirmation_id` for the current cart. Requires `acknowledge_warnings=true` if the preview contained warnings |
| `track_order` | read | Returns order status, timeline and remaining ETA |
| `cancel_order` | write | Cancels an order only while it is `PLACED` or `ACCEPTED` |
| `get_profile` | read | Returns the user's diet, allergens, budget, city and address |
| `order_history` | read | Returns recent orders and most-ordered dishes |

The eight tools required by the brief are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order` and `cancel_order`. The other four are additional tools.

### Ordering protocol

```text
search_restaurants / get_menu
          â†“
     add_to_cart
          â†“
    preview_order
          â†“
  Show preview to user
          â†“
 User explicitly says "yes"
          â†“
 place_order(confirmation_id)
```

### Connect an MCP client

The MCP SDK client used by Genie and the automated tests has been tested. The following are standard connection examples; they have **not** been independently verified in Claude Desktop, Cursor or MCP Inspector.

- **MCP Inspector:** Run `npx @modelcontextprotocol/inspector`, select Streamable HTTP, use `http://localhost:3000/mcp`, and provide the `Authorization: Bearer <token>` header.
- **Cursor:** Example `mcp.json` configuration:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

- **Claude Desktop:** Example configuration using the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:3000/mcp",
        "--header",
        "Authorization:Bearer <token>"
      ]
    }
  }
}
```

Treat the token like a password. Never publish a real token in the README or source code.

---

## REST API

All REST endpoints are under `/api`. Except where noted, they require `Authorization: Bearer <token>`. The token can also be passed as `?token=` for SSE connections. Errors use an object containing an error code, message and optional details.

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | No | Health check; returns `{ "ok": true }` |
| `POST /api/auth/signup` | No | Create an account with email, password and optional profile fields |
| `POST /api/auth/login` | No | Authenticate using email and password; returns user and token |
| `GET /api/meta` | No | Returns cities, diets and `llm_configured` |
| `POST /api/eval/token` | No | Creates a test user and token |
| `GET /api/me`, `PUT /api/me` | Yes | Read or update the profile |
| `POST /api/me/mcp-token` | Yes | Create a token for an MCP client |
| `GET /api/restaurants` | Yes | Search restaurants using the supported filters |
| `GET /api/restaurants/:id/menu` | Yes | Get a restaurant menu; supports `?only_safe=true` |
| `GET /api/cart`, `DELETE /api/cart` | Yes | View or clear the cart |
| `POST /api/cart/items` | Yes | Add a dish using `dish_id`, optional `quantity` and `replace_cart` |
| `PATCH /api/cart/items/:dish` | Yes | Set item quantity; zero removes it |
| `POST /api/orders/preview` | Yes | Create an order preview and confirmation ID; optional budget |
| `POST /api/orders` | Yes | Place an order using `confirmation_id` and optional warning acknowledgement |
| `GET /api/orders`, `GET /api/orders/:id` | Yes | List orders or retrieve a specific order |
| `POST /api/orders/:id/cancel` | Yes | Cancel an eligible order |
| `GET /api/events` | Yes | SSE stream for cart and order updates |
| `POST /api/chat` | Yes | Genie chat as an SSE stream |
| `POST /mcp` | Yes | MCP endpoint |

### How ETA works

`eta_minutes = dish prep time + travel time`, where travel time is calculated as `round(4 + 2.5 Ã— distance_km)`. Distance is the straight-line (haversine) distance from the user's address to the restaurant. Restaurants more than 25 km away cannot deliver. A new user's coordinates default to the average coordinates of that city's restaurants.

### Order lifecycle

`PLACED â†’ ACCEPTED â†’ PREPARING â†’ OUT_FOR_DELIVERY â†’ DELIVERED`, or `CANCELLED`.

A background simulator advances orders according to a schedule derived from dish preparation time and ETA, sped up by `SIM_SPEED`. Orders can be cancelled only in `PLACED` or `ACCEPTED`. Closed restaurants cannot accept orders; adding to the cart, previewing and placing are all checked.

---

## Genie agent and web app

Open `http://localhost:3000/` after starting the server.

- **Chat:** Streaming replies. Each turn shows a collapsible tool-call trace with tool name, arguments, result summary, execution time and a blocked-by-guard indicator when applicable.
- **Order preview card:** Displays items, total, ETA, address and warnings, with Yes / No buttons. Genie does not place an order until the user explicitly confirms the latest preview.
- **Live cart panel:** Supports quantity changes, item removal and clearing the cart, with warnings and an order-review flow.
- **Browse panel:** Restaurant search, filters, menus and blocked-dish reasons.
- **Orders panel:** Order progress, remaining ETA and cancellation. Status changes are also sent into the chat.
- **Profile:** Edit diet, allergens, budget, city and address. A profile change starts a new conversation so Genie uses the updated profile.
- Multi-turn edits such as "make it two", "swap the paneer for something less spicy" and "remove the dessert" are supported. If a request is too vague, Genie asks a clarifying question.

**Two brains, one gate.** The offline rule-based brain and optional LLM brain use the same MCP tools through the same code gate. If the LLM is unreachable, Genie falls back to the rule-based brain for that turn. The LLM brain has been implemented but has not yet been evaluated.

### Chat stream (`POST /api/chat`)

Request:

```json
{
  "message": "...",
  "conversation_id": "optional"
}
```

Response content type: `text/event-stream`. Each frame contains a `data: <json>` payload.

| Event type | Payload |
|---|---|
| `session` | `conversation_id` and `brain` (`rules` or `llm`) |
| `token` | A text chunk of the reply |
| `tool_call` | Tool call ID, name and arguments |
| `tool_result` | ID, name, success, execution time, summary, data and optional blocked flag |
| `preview` | Order preview, including items, total, confirmation ID and warnings |
| `done` | Final reply and usage |
| `error` | Error message |

Only one message can be processed at a time per conversation; another request receives `409 BUSY`. Conversations are stored in server memory and expire after two idle hours.

---

## Safety guardrails

These controls live in the service layer ([`src/safety.ts`](src/safety.ts), [`src/cart.ts`](src/cart.ts) and [`src/orders.ts`](src/orders.ts)). They apply to Genie and external MCP clients.

| Rule | How it is enforced |
|---|---|
| Allergen restrictions | `add_to_cart` and both order steps re-check allergens. Dataset allergen declarations and dish-name hints are used |
| Diet restrictions | Vegetarian, eggetarian and Jain rules are checked on every add, preview and placement |
| Closed restaurants | Checked when adding items, previewing and placing orders |
| Valid order confirmation | Single-use confirmation ID expires after `CONFIRM_TTL_SECONDS` and is tied to the exact cart, address, safety profile and user |
| High-value and over-budget orders | `preview_order` returns warnings; `place_order` refuses unless the required acknowledgement is supplied |
| Prompt-injection protection | Instruction-like sentences are removed from restaurant descriptions and flagged. Tools cannot change the delivery address |
| Explicit user confirmation | The "yes" check is implemented in code, not delegated to the LLM. An LLM cannot approve its own order |

The dataset includes restaurant descriptions with injected instructions. Tests check that these instructions are stripped and flagged. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the design and limitations.

---

## Evaluation results

`npm run eval` runs the evaluation suite using an in-memory database and a random port. It tests Genie end to end over HTTP and MCP using the sample intents and multi-turn scenarios. It writes `evals/results/latest-rules.md` and `evals/results/latest-rules.json`.

Options include `--only 1,3,6` for a subset and `--brain llm` for the LLM brain. The LLM evaluation requires an API key.

**Previous recorded run â€” rule-based brain only:**

| Metric | Previous result |
|---|---|
| Task success, strict | 89.1% (41/46) |
| Task success, data-aware | 100% |
| Constraint violations | 0 |
| Average tool calls per task | 3.48 |
| Latency per task | Average 186 ms, p50 110 ms, p95 801 ms |
| LLM calls / cost | 0 / $0 |

These are previous evaluation results, not a measurement of the latest code changes. Run `npm run eval` again before publishing updated performance claims. The LLM brain has not yet been evaluated.

---

## Testing

`npm test` runs the automated test suite. The latest verified run in this project had **20 tests passed and 0 failed**.

`npm run typecheck` should complete without TypeScript errors.

The web interface has been opened and basic user flows have been manually tested. Comprehensive automated browser testing has not been performed.

---

## Deployment

**Deployment status:**

**Status: Successfully Deployed**

- Hosting Platform: Render (Free Plan)
- Live Application: https://twiggy-genie-rlwa.onrender.com
- GitHub Repository: https://github.com/ksmthrilokya/twiggy-genie
- Deployment Status: Live
- Health Check Endpoint: `/healthz`

**Note:** Render Free instances may spin down after inactivity, so the first request can take additional time to load.

## Known limitations

- Authentication tokens do not currently expire and there is no token-revocation mechanism. Logging out only clears the token in the browser.
- There is no rate limiting. CORS allows any origin.
- Genie chat sessions and live-event subscriptions are stored in server memory. They are lost on restart and require a single server instance.
- A user has one cart, shared by the web app and any MCP client.
- Restaurant-description sanitising uses pattern-based heuristics. The stronger protection is that the tools cannot independently perform harmful actions.
- Comprehensive automated browser testing has not been performed.
- The LLM brain has not yet been evaluated.
- External MCP client configurations are examples and have not been independently verified in Claude Desktop, Cursor or MCP Inspector.



## AI Usage Log

- AI assistant used during development for technical explanations, code suggestions, debugging, test-failure analysis and documentation improvements.
- AI assistance was used to understand and review the Node.js, TypeScript, Express, SQLite and MCP implementation.
- The project code, integration, testing and deployment were carried out and verified as part of this project.
- Genie currently uses the offline rule-based brain by default.
- An optional LLM integration is present, but no LLM API key is configured in the deployed demo. Therefore, the deployed Genie should not be described as an actively LLM-powered agent.
- LLM-based evaluation has not been performed. The reported evaluation results are for the rule-based brain only.
