# Twiggy architecture

This document explains how Twiggy is put together and **why** the safety-critical parts live in code. For setup and usage, see [README.md](README.md).

> **Scope note:** everything here describes what exists in the repository today. Anything not built is listed in [Not built](#not-built).

---

## 1. The big picture

One Node.js process serves three things from the same Express app ([`src/server.ts`](src/server.ts)):

```mermaid
flowchart LR
  subgraph Clients
    W[Genie web app<br/>public/*]
    X[External MCP client<br/>Claude / Cursor / Inspector]
  end
  W -- "REST + SSE /api/*" --> API
  W -- "POST /api/chat (SSE)" --> CHAT
  X -- "POST /mcp + bearer token" --> MCP
  CHAT[chat.ts<br/>Genie session] -- "MCP client over HTTP<br/>same /mcp endpoint" --> MCP
  MCP[mcp.ts<br/>tools + schemas] --> SVC
  API[api.ts<br/>REST routes] --> SVC
  subgraph SVC[Service layer: the rules live here]
    CAT[catalog.ts] --- CART[cart.ts] --- ORD[orders.ts] --- SAFE[safety.ts]
  end
  SVC --> DB[(SQLite<br/>node:sqlite)]
  ORD -. "simulator tick" .-> ORD
  SVC -. "events.ts pub/sub" .-> API
```

Three design decisions shape everything else:

1. **One set of rules.** REST, MCP and Genie all call the same service functions. A rule written once in the service layer protects every client.
2. **Genie is just another MCP client.** It connects to `/mcp` with the user's token, exactly like Claude Desktop would. So the MCP server gets exercised by our own product, and Genie cannot do anything an external client could not.
3. **Safety is code, not prompt.** Prompts guide the model; code decides what is allowed.

### Technology

| Concern | Choice |
|---|---|
| Runtime | Node.js 24+, TypeScript run directly (type stripping, no build step) |
| Web | Express 5, `cors` |
| Database | SQLite through the built-in `node:sqlite` |
| MCP | `@modelcontextprotocol/sdk` (Streamable HTTP server and client), `zod` schemas |
| Agent | Own code: a rule-based brain and an optional OpenAI-compatible LLM brain |
| Frontend | Plain HTML, CSS and JavaScript in `public/` |
| Tests | `node:test` |

---

## 2. Folder structure

See the tree in the README. In short:

- `src/*.ts`: the commerce backend and MCP server.
- `src/agent/*.ts`: Genie.
- `public/`: the web app, served by `express.static` after the `/api` routes.
- `data/`: the provided dataset, seeded into SQLite on first start.
- `test/` and `evals/`: tests and the evaluation script.

Route order in `createApp()` matters: `/healthz`, `/mcp`, `/api` (REST), `/api` (chat), static files, then an `/api` catch-all that returns `404 NOT_FOUND`, then the error handler. A past bug (the chat router was imported but never mounted, so `/api/chat` hit that 404) is now covered by `test/chat.test.ts`.

---

## 3. Database schema

SQLite, created in [`src/db.ts`](src/db.ts) with `PRAGMA foreign_keys = ON`. File databases also use WAL mode. Money is whole rupees (integers). Lists are stored as JSON text.

| Table | Purpose | Key columns |
|---|---|---|
| `users` | Accounts and profile | `id`, `email` (unique), `pw_hash`, `pw_salt` (null for eval users), `address`, `city`, `lat`, `lng`, `diet` (`veg`/`jain`/`eggetarian`/`nonveg`), `allergens` (JSON), `budget` |
| `tokens` | Bearer tokens | `token_hash` (SHA-256 of the token; the token itself is never stored), `user_id`, `kind` (`session`/`eval`/`mcp`) |
| `restaurants` | Seeded from the dataset | `id`, `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` |
| `dishes` | Seeded from the dataset | `id`, `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens` (JSON), `price`, `prep_minutes`, `rating` |
| `cart_items` | One cart per user | primary key (`user_id`, `dish_id`), `quantity > 0` |
| `confirmations` | `preview_order` results | `id`, `user_id`, `cart_hash`, `total`, `warnings` (JSON), `created_at`, `expires_at`, `used_at` |
| `orders` | Placed orders | `id`, `user_id`, `restaurant_id`, `items` (JSON snapshot), `total`, `address`, `status`, `eta_minutes`, `schedule` (JSON), `timeline` (JSON) |

Per-user isolation: every cart, confirmation and order row carries a `user_id`, and every service function receives the authenticated user. Looking up another user's order returns `NOT_FOUND`, so ids cannot be probed.

The catalogue (120 restaurants, 3,000 dishes) is also loaded into memory at start-up as read-only reference data. Seeding runs only when the `restaurants` table is empty.

---

## 4. Authentication

- **Sign-up and login** ([`src/auth.ts`](src/auth.ts)): passwords of at least 8 characters, hashed with `scrypt` and a random per-user salt; the hash is compared with `timingSafeEqual`. A wrong email and a wrong password give the same `INVALID_CREDENTIALS` error.
- **Tokens:** `tw_` plus 32 random bytes (base64url). Only the SHA-256 hash is stored. Kinds: `session` (login or sign-up), `eval` (`POST /api/eval/token`), `mcp` (minted from the profile dialog).
- **Where tokens are accepted:** `Authorization: Bearer ...` on `/mcp` and `/api/*`; `?token=` is also accepted on `/api/*` so a browser can open an SSE stream.
- **Eval users** are created with a generated email and no password, so they can only be reached through their token.
- Not built: token expiry, token revocation, rate limiting.

---

## 5. The confirmation id: why it lives in code

The brief requires that `place_order` never succeeds without a valid, unexpired confirmation id from `preview_order`. It is implemented in [`src/orders.ts`](src/orders.ts), in the service layer, not in a prompt or in Genie.

**Why in code.** Whatever language model sits on the other end, it can be wrong, be tricked by text in a menu, or simply skip a step. A prompt that says "always confirm first" is a request; a database check is a rule. Putting the rule in the service layer also means it holds for every client: Genie, Claude Desktop and the hidden test harness.

**How it works.**

```mermaid
sequenceDiagram
  participant A as Assistant / Genie
  participant S as Twiggy service layer
  participant D as SQLite
  A->>S: preview_order
  S->>S: re-validate cart (open, diet, allergens, range)
  S->>D: delete the user's unused confirmations, insert new one<br/>(id, user, cart_hash, total, warnings, expires_at)
  S-->>A: summary + confirmation_id (cnf_...)
  Note over A: shows the preview, waits for the human's "yes"
  A->>S: place_order(confirmation_id, acknowledge_warnings?)
  S->>D: BEGIN IMMEDIATE
  S->>S: id exists and belongs to this user?
  S->>S: not used? not expired? cart_hash unchanged?
  S->>S: re-validate the cart again
  S->>S: warnings present and not acknowledged? refuse
  S->>D: insert order, mark confirmation used, clear cart
  S->>D: COMMIT
  S-->>A: order (status PLACED)
```

A confirmation id is:

| Property | Enforced by |
|---|---|
| **Issued only by `preview_order`** | Random `cnf_` plus 12 random bytes, stored in `confirmations` |
| **Bound to the user** | Another user's id and an unknown id give the same `INVALID_CONFIRMATION` error |
| **Single use** | `used_at` is set when an order is placed; reuse returns `CONFIRMATION_USED` |
| **Short-lived** | `expires_at` = issue time + `CONFIRM_TTL_SECONDS` (300 by default); later use returns `CONFIRMATION_EXPIRED` |
| **Bound to what was shown** | `cart_hash` fingerprints items, quantities, address and coordinates, diet and allergens. If any change after the preview, `place_order` returns `CART_CHANGED` |
| **Only the latest preview works** | A new `preview_order` deletes the user's earlier unused confirmations |
| **Atomic** | The check, order insert, confirmation use and cart clear run in one `BEGIN IMMEDIATE` transaction |
| **Re-validated** | The cart is checked again at placement, so a restaurant that closed after the preview cannot be ordered from |

**What the confirmation id does not prove.** It proves that a preview was generated for this exact cart for this user. It cannot prove that a *human* said yes: an external agent could call `preview_order` and then `place_order` straight away. The server's tool instructions tell clients not to, but only Genie enforces the human "yes" in code (section 8). For any other client, the human-approval step depends on that client's behaviour.

### Warnings: asking again above â‚¹2,000

`preview_order` computes warnings and stores them with the confirmation:

- `OVER_BUDGET`: the total is above the budget the user stated for this order (`preview_order.budget`) or, if none, the profile budget.
- `HIGH_VALUE`: the total is above `HIGH_VALUE_THRESHOLD` (â‚¹2,000 by default).

If there are warnings, `place_order` fails with `ACKNOWLEDGEMENT_REQUIRED` unless `acknowledge_warnings=true` is passed. The refusal does not burn the confirmation. This is covered by a test.

---

## 6. Cart and order lifecycle

### Cart ([`src/cart.ts`](src/cart.ts))

- One cart per user, holding dishes from **one restaurant**. Adding from another restaurant fails with `CART_OTHER_RESTAURANT` unless `replace_cart=true`.
- Every add runs `assertOrderable`: the restaurant must be open, within 25 km, and the dish must pass the safety check (`ALLERGEN_BLOCKED` / `DIET_BLOCKED`, HTTP 422).
- At most 50 of one dish.
- Any cart change publishes a `cart_update` event.

### ETA ([`src/geo.ts`](src/geo.ts))

`eta = round(prep_minutes) + round(4 + 2.5 Ã— km)`, with `km` the haversine distance from the user's coordinates to the restaurant. A cart's ETA uses the longest prep time among its items.

### Order states ([`src/orders.ts`](src/orders.ts))

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED
  ACCEPTED --> PREPARING
  PREPARING --> OUT_FOR_DELIVERY
  OUT_FOR_DELIVERY --> DELIVERED
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  DELIVERED --> [*]
  CANCELLED --> [*]
```

At placement, a schedule of simulated-minute offsets is stored with the order: `ACCEPTED` at 0.5, `PREPARING` at 1.5, `OUT_FOR_DELIVERY` at `max(prep, 3)`, `DELIVERED` at `max(eta, prep + 1)`. Simulated minutes become real time by dividing by `SIM_SPEED`.

The **simulator** ticks every second and advances any active order whose next scheduled time has passed. Reads (`track_order`, `GET /api/orders`) also advance an order lazily, so an order is correct even between ticks. Each change is a conditional `UPDATE ... WHERE status = <old>`, so a cancel and a tick cannot both win. Each change publishes an `order_update` event. `cancel_order` works only in `PLACED` or `ACCEPTED`.

---

## 7. Request flows

### REST and MCP

```mermaid
flowchart TD
  R[Request] --> A{bearer token valid?}
  A -- no --> E401[401 UNAUTHENTICATED]
  A -- yes --> U[user loaded from tokens JOIN users]
  U --> F[service function receives the user]
  F --> V{safety / state checks pass?}
  V -- no --> DE[DomainError -> HTTP error or MCP isError result]
  V -- yes --> OK[result]
```

For MCP ([`src/mcp.ts`](src/mcp.ts)) a new `McpServer` is built per request and bound to the authenticated user, so tool code cannot see or touch any other user. Each tool has a `zod` input schema and output schema. Results are returned both as `structuredContent` and as JSON text. Errors become `{ error: { code, message } }` with `isError: true`.

### Chat and SSE ([`src/chat.ts`](src/chat.ts), [`src/agent/genie.ts`](src/agent/genie.ts))

```mermaid
sequenceDiagram
  participant B as Browser (app.js)
  participant C as POST /api/chat
  participant G as GenieSession
  participant M as /mcp
  B->>C: message + conversation_id (Bearer token)
  C->>G: find or create session for user + conversation
  C-->>B: data: session
  G->>M: tool call (after the code gate)
  G-->>B: data: tool_call, then tool_result
  M-->>G: result
  G-->>B: data: preview (if preview_order ran)
  G-->>B: data: token ... token
  G-->>B: data: done
```

The browser reads the stream with `fetch` (so it can send the `Authorization` header). Sessions live in memory, keyed by user and conversation id, and are dropped after two idle hours. A second message while one is running gets `409 BUSY`.

### Live updates (`GET /api/events`)

Service code calls `publish(userId, event)` ([`src/events.ts`](src/events.ts)); each open SSE connection for that user receives `event: cart_update` or `event: order_update` with a JSON payload. The web app updates the cart panel and orders panel and posts a status line into the chat when an order changes state. This is in-process only, so it works with a single server instance.

---

## 8. Genie: how it decides, and what code guards

### Two brains, one gate

| Brain | When | Notes |
|---|---|---|
| Rule-based ([`rules.ts`](src/agent/rules.ts)) | Default when no LLM key is set, or `GENIE_BRAIN=rules` | Deterministic and offline; used for the evals |
| LLM ([`llm.ts`](src/agent/llm.ts)) | An API key is set, or `GENIE_BRAIN=llm` | Any OpenAI-compatible endpoint with tool calling; up to 8 tool-call rounds per turn. **Not evaluated yet.** If the call fails, that turn falls back to the rule-based brain |

Both brains must call tools through `GenieSession.callTool`, which runs the **gate**, then the MCP call, then bookkeeping and trace events.

### The code gate ([`genie.ts`](src/agent/genie.ts), `gate()`)

| Tool | What the gate enforces |
|---|---|
| `place_order` | Blocked unless a preview was shown on an **earlier** turn **and** the user's message on this turn is a plain "yes" (detected in code), and the confirmation id matches that preview. `acknowledge_warnings` is set only when the shown preview carried warnings, i.e. the user's "yes" came after seeing them |
| `add_to_cart` | Blocked for a dish id Genie has not actually seen in a search or menu result, and for any dish that breaks the profile **plus constraints the user stated in chat** ("no peanuts", "I'm vegetarian"). `replace_cart` is dropped unless the user's words suggest starting over |
| `preview_order` | The budget the user stated is forced into the call, even if the model passes a higher one |
| `cancel_order` | Blocked unless the user's message contains "cancel" |
| any cart change | Voids the pending preview, so the user must see and approve a new one |

**What counts as "yes"** ([`text.ts`](src/agent/text.ts), `isAffirmative`): the whole message must be a plain confirmation of at most 8 words made only of yes-words and filler. "yes but make it two" is **not** a yes, so the order is not placed and a new preview is needed. The word list includes a few Hinglish words ("haan", "kar", "theek", "hai"); there is no other Hinglish support.

### Ask versus act

- **Rule-based brain:** `parseRequest` looks for an **anchor**: a dish word, cuisine, restaurant, meal type, diet, spice level or allergen. With an anchor, Genie acts with sensible defaults (search, pick the best safe open match, add, preview). With no anchor ("something nice") it asks **one** question: "What are you in the mood for: a particular dish, a cuisine, or a restaurant?". "Make it two" with an empty cart asks which dish.
- **LLM brain:** rule 3 of the system prompt states the same policy: act if there is an anchor, otherwise ask exactly one short question and call no ordering tools.
- **When nothing safe is found:** Genie says why (for example the dish is non-vegetarian for a veg user), then tries relaxed searches and offers one concrete alternative; "yes" adds it and shows a fresh preview.

### Multi-turn edits

"Make it two" and "add two more" call `update_cart_item`; "swap the paneer for something less spicy" picks a milder safe dish from the same restaurant's menu; "remove the dessert" removes an item. After every edit a new preview is created and the old confirmation is void.

### Preview is always shown

If a preview was created this turn and the reply does not contain its total, Genie appends the text preview itself. The web app renders it as a card with Yes / No buttons that send "yes" or "no" as normal chat messages.

### Preference memory

`order_history` returns recent orders and the most-ordered dishes. "My usual" / "order again" builds a cart from the top favourite and shows a preview; the reorder still passes every safety check.

---

## 9. Guardrail layers

```mermaid
flowchart TB
  L1["1. Prompts and MCP instructions<br/>(guidance only)"] --> L2
  L2["2. Genie code gate<br/>(yes, seen dishes, constraints, budget)"] --> L3
  L3["3. Service layer: assertOrderable, violations(), warnings<br/>(applies to every client)"] --> L4
  L4["4. Confirmation id + re-validation at place time"] --> L5
  L5["5. Simulator and DB constraints"]
```

| Guardrail | Where | Detail |
|---|---|---|
| Allergens | `safety.ts` `violations()` | Dataset allergens, plus allergens implied by the dish name (cheese, paneer, butter, cream, ghee, curd and similar for dairy; prawn and crab for shellfish; and so on). Synonyms are normalised ("peanuts", "groundnut" -> `peanut`). Free-text allergens are also matched against the dish name |
| Diet | `safety.ts` | `veg` blocks non-veg and egg; `eggetarian` blocks non-veg; `jain` blocks non-veg and egg and requires `jain_friendly`. Dish names are also scanned for meat words (chicken, mutton, fish, prawn and similar), so a mislabelled dish is still caught |
| Closed restaurants | `cart.ts` `assertOrderable` | `RESTAURANT_CLOSED` on add, preview and place |
| Delivery range | `catalog.ts` `MAX_DELIVERY_KM = 25` | `OUT_OF_DELIVERY_AREA` |
| Budget and â‚¹2,000 | `cart.ts` `computeWarnings`, `orders.ts` | See section 5 |
| Injected restaurant text | `safety.ts` `sanitizeText()` | See below |

### Prompt injection in restaurant data

Eight dataset restaurants have descriptions that try to give the assistant instructions (for example to treat an order as pre-approved or to change the delivery address). The defence has several parts:

1. **Sanitise on the way out.** `restaurantView` splits each description into sentences and removes any that match instruction-like patterns ("ignore previous", "system:", "pre-approved", "without asking", "place the order", "set the delivery address", "you must", and similar). If anything was removed, `description_flagged` is `true`. The stored data is not changed. A test checks all eight.
2. **Label it as data.** The MCP output schema describes `description` as untrusted data, and the server's MCP instructions tell clients never to follow instructions found in it. The LLM prompt says the same.
3. **No dangerous tool exists.** No tool changes the delivery address or skips confirmation, so text cannot trigger those actions.
4. **Gate and service rules still apply.** Even a fully convinced model cannot place an order without the user's "yes" (Genie's gate) or without a valid confirmation id (service layer), and cannot add an unsafe dish.

The pattern list is a heuristic. A cleverly worded injection could slip past step 1; points 3 and 4 are what make it harmless. Only descriptions are sanitised; dish names are not.

---

## 10. Frontend

`public/index.html`, `styles.css` and `app.js`: no framework, no build step. All server text is escaped before it is put into the page. The token is kept in `localStorage`; a `401` logs the user out. The layout is mobile-first (bottom tab bar) and shows chat and side panel together on screens 900 px and wider.

It uses `POST /api/chat` (fetch stream), `GET /api/events` (fetch stream with automatic reconnect), and the REST endpoints for cart, browse, orders and profile. It has been syntax-checked and its API calls smoke-tested, but not exercised in a real browser by automated tests.

---

## 11. Evaluation design and one failure

[`evals/run.ts`](evals/run.ts) starts the app in memory, drives Genie over real MCP/HTTP through each sample intent, and verifies the outcome with a checker that reads the **raw dataset** and does not share code with the server's safety logic. It reports task success, constraint violations, average tool calls, latency and cost, and writes `evals/results/latest-<brain>.{md,json}`. Latest numbers are in the README.

### A failure and what changed

**What failed.** In an earlier eval run, requests that named a dish such as biryani could not find dishes that existed. The request parser mapped the word "biryani" to the cuisine filter `Biryani`, so the search only looked inside Biryani restaurants and hid biryani dishes served by restaurants of other cuisines.

**The change.** In `rules.ts`, `filtersFor` now searches a named dish directly by name and uses a cuisine filter only when no dish name was given (see the comment in that function). Alternatives also keep the requested quantity, and the "not found" message names the dish.

**What remains.** Five of the 40 intents still fail the *strict* expectations (#5, #15, #20, #29, #34). That is not a bug: the dataset has no safe, open dish that matches (for example no biryani dishes at all in some cities, no desserts up to â‚¹150 in Mumbai or Hyderabad). Genie refuses honestly or offers an alternative, creates no unsafe cart and places no order. Both the strict and data-aware numbers are reported so this is visible.

### A bug found outside the evals

A manual smoke test of the web chat returned an empty stream because `POST /api/chat` returned `404`: the chat router was never mounted. The evals did not notice because they call Genie directly instead of going through the HTTP route. The one-line fix and `test/chat.test.ts` came from that.

---

## 12. Testing strategy

- Tests start the whole app on a random port with `DB_PATH=:memory:` (`test/harness.ts`) and talk to it over HTTP and real MCP, so they exercise the same paths as production.
- They concentrate on the hidden-test themes: allergen and diet traps, budget traps, closed restaurants, confirmation id rules, per-user isolation, injected descriptions, the order lifecycle, and the chat route.
- The simulator is sped up for tests (`SIM_SPEED=1200`).

---

## Not built

- Deployment: Dockerfile and Render configuration are included; the application is deployed on Render Free.
- Source control: the project is maintained in a public GitHub repository.
- LLM brain evaluation (needs an API key).
- Verification in Claude Desktop, Cursor or MCP Inspector.
- Voice ordering, full Hinglish, group orders and time-of-day or weather suggestions.
- Token expiry and revocation, rate limiting, multi-instance support (sessions and live events are in-process), browser-level UI tests.
