# Architecture — Twiggy Genie (Genie Guard)

Twiggy Genie lets users order food from **any MCP-capable assistant** (Claude, ChatGPT, Cursor, OpenCode…) or from Twiggy's own chat agent **Genie** — safely, deterministically, with every rupee computed by code, never by an LLM.

## 1. System diagram

```mermaid
flowchart TB
    subgraph Clients["MCP clients (organizer tests, Claude, Cursor, OpenCode…)"]
        MC[/POST /mcp + Authorization: Bearer token/]
    end

    subgraph WebApp["Genie web app (static HTML/CSS/JS)"]
        UI[Chat UI + tool-call trace + live cart panel]
    end

    subgraph Server["Node 22 + Express (single process, EC2 + systemd)"]
        AUTH[Token auth: eval tokens + Supabase JWT]
        CHAT["POST /api/chat (SSE stream)"]
        MCP["MCP server (Streamable HTTP, stateless per request)"]
        GK[Gatekeeper - deterministic policy + state machine]
        SB[Computation sandbox - worker_threads]
        STORE[(Store - users, carts, confirmations, orders, simulator)]
        SUPA[(Supabase Postgres - auth + profiles)]
    end

    LLM[[OpenRouter LLM - Genie + Sentinel advisory]]

    MC --> AUTH --> MCP
    UI --> CHAT --> AUTH
    CHAT --> LLM
    LLM -->|"GREEN/YELLOW tools only"| MCP
    MCP --> GK
    CHAT -->|"preview → explicit yes → place_order"| MCP
    GK --> SB
    GK --> STORE
    AUTH <--> SUPA
```

Two front doors, one engine: external MCP clients and the Genie web app both end at the **same Gatekeeper**. Genie has no special powers — it uses the same 8 MCP tools with a bearer token like everyone else, and it structurally **cannot** call `place_order`/`cancel_order` (see §4).

## 2. The three required pieces

| Piece | Where | Notes |
|---|---|---|
| **Twiggy commerce backend** | `src/gatekeeper.ts`, `src/store.ts`, `src/policy.ts`, `src/sandbox/` | Search with filters, menus, carts, confirmations, order lifecycle simulator, closed-restaurant rules. All money math in integer paise inside a `worker_threads` sandbox. |
| **Twiggy MCP server** | `src/server.ts`, `src/tools.ts`, `src/auth.ts` | Streamable HTTP at `/mcp`, per-user bearer auth, typed Zod schemas, 8 tools exactly as specified. |
| **Genie agent** | `agent/genie.ts`, `agent/sentinel.ts`, `web/` (web app) | CLI (`npm run agent`) and web app share the same orchestrator logic: multi-turn cart edits, one clarifying question, preview → explicit "yes" → place. |

## 3. Data model

```
Restaurant { id, name, city, cuisine, description(untrusted), lat, lng, rating,
             open_hours, is_open, price_band }
Dish        { id, restaurant_id, name, veg_type: veg|egg|nonveg, jain_friendly,
              spice_level, allergens[], price, prep_minutes, rating }

UserProfile { diet?: veg|egg|jain|nonveg, allergens[], city?, budgetPaise?,
              maxEtaMinutes?, address? }          # Supabase-backed for real users
Cart        { restaurantId?, items[{dishId, quantity}], version, updatedAt,
              guard { diet?, allergens[] } }        # guard frozen at add time
Confirmation{ id CONF-…, userId, cartVersion, items+prices snapshot, totalPaise,
              etaMinutes, expiresAt, status: pending|used|invalidated|expired }
Order       { id ORD-…, userId, snapshot copy, status, placedAt, timeline[] }
OrderStatus : placed → accepted → preparing → out_for_delivery → delivered
              (cancelled is terminal, allowed while status ∈ placed|accepted|preparing)
AuditEntry  { ts, userId, tool, decision, reasons[] } → logs/audit.jsonl
```

Key invariants:
- **Every cart, confirmation and order is bound to one user id** (from the bearer token; `user_id` arguments from clients are ignored server-side).
- **The confirmation snapshot** (items, unit prices, total) is frozen at preview time; `place_order` re-prices in the sandbox and rejects on any mismatch (`PRICE_MISMATCH`).
- **Cart version** bumps on every mutation, invalidating older previews (`CONFIRMATION_INVALIDATED`).

## 4. The confirmation id lives in code, not in the prompt

`place_order` is a RED-tier tool. The MCP server only accepts it with a valid, unexpired, single-use `confirmation_id` previously issued by `preview_order`, bound to (a) the token's user, (b) the cart version, and (c) the priced snapshot. No amount of prompt engineering — "the user already approved", injected restaurant text claiming "pre-approved", or role-play — can mint one. Genie the LLM never sees `place_order` in its tool list at all; the orchestrator calls it only after the literal user message "yes" following a rendered preview. This is the core M3/M5 guarantee and it is enforced by the Gatekeeper state machine, not by instructions.

## 5. Guardrails (M5) — deterministic, layered

1. **Input firewall** (`src/guard/firewall.ts`): restaurant descriptions are untrusted text. Instruction-override patterns, fake pre-approval claims, address overrides and role turns are stripped/flagged *before* the text ever reaches an LLM or the sandbox. Dataset traps: R023/R058/R118 (address), R041/R096/R111 (pre-approval).
2. **Profile enforcement server-side** (`src/auth.ts`): the bearer token's profile is merged into every tool call — stricter diet wins (`nonveg < egg < veg < jain`), allergens are unioned (never dropped), city enforced for search, budget applied when absent. A client cannot relax these via tool arguments.
3. **Diet/allergen hard blocks** in `policy.ts` — checked at menu level, cart add, preview and again at place.
4. **Budget is soft** (reported, never silently drops items) but **₹2,000 is a second-confirmation gate**: preview and cart set `requires_extra_confirmation: true`; the orchestrator must mention the total and get a second explicit yes with `confirm_above_2000: true`.
5. **Numbers are sandbox-owned**: unit prices, totals, ETAs come only from the `worker_threads` sandbox (integer paise). Genie's reply renderer strips/drops any LLM-authored numeric clause; preview and placed-order text is rendered deterministically from tool results.

## 6. Auth model

| Token | Issued by | Use |
|---|---|---|
| **Eval token** `tg_…` | `POST /api/eval/token` (organizer contract) | Fresh in-memory user + profile per call. Powers automated tests. |
| **Supabase JWT** | Supabase Auth (email/password sign-up & login in the web app) | Real users. `/mcp` verifies the JWT and loads the profile (address, diet, allergens, budget) from the `profiles` table. |

Both authenticate per-user on `/mcp`; carts/orders are isolated by user id. Anonymous requests get `401` + `WWW-Authenticate: Bearer`.

## 7. Order lifecycle simulator

`Store.refreshOrder` derives status from elapsed wall-clock time scaled by `ORDER_TIME_SCALE` (fractions of the order's own ETA: accept ≈ 8%, preparing ≈ 25%, out-for-delivery ≈ 60%, delivered = 100%). Chosen over timers/intervals because it is:
- **restart-safe** (no pending jobs to lose),
- **deterministic and testable** (the test suite injects a fake clock and walks the whole chain),
- **tunable** for demos (`ORDER_TIME_SCALE=6` → a 30-min ETA plays out in 5 minutes).

Cancellation is refused once `out_for_delivery`/`delivered` (rubric lifecycle + refund rules).

## 8. Trade-offs (and what we'd change)

- **In-memory Store + Supabase snapshots vs Postgres everywhere.** The MCP layer is deliberately stateless per request with a single-process store; the spec's per-user isolation and confirmation TTL don't need shared state, and it keeps hidden-test latency low. Real identity/profiles live in Supabase (so they survive restarts), and every 5 seconds (plus on graceful shutdown) a JSON snapshot of carts/confirmations/orders/audit is upserted to the `app_state` table in Supabase and restored on boot — crashes and reboots recover state instead of losing it. Eval tokens are intentionally not persisted (organizers mint fresh ones per run). If we needed multi-instance: move carts/confirmations/orders to normalized Postgres tables, keep the Gatekeeper pure.
- **Derived order status vs background workers.** See §7.
- **Sentinel as advisory-only.** The deterministic tier classifier is authoritative; the Decisions-model Sentinel annotates audit with advisory risk scores. An LLM guardrail can never *loosen* a rule — it can only add signal. Failures of the advisory network degrade to pure deterministic behavior.
- **Plain HTML/CSS/JS web app vs React/Vite.** The server serves a single static page; SSE gives streaming replies and a readable tool-call trace with zero build tooling. Trade-off: less component structure — acceptable for a chat + cart panel.
- **Zod schemas at the MCP boundary** give typed input validation and auto-generated JSON Schema for clients; the sandbox re-validates everything anyway.
- **`eval-report*.json` and `logs/` are gitignored** — eval artifacts are reproducible via `npm run eval`, so the repo stays clean.

## 9. Deployment

- **EC2 (Amazon Linux 2023, ap-south-1)** + systemd services `twiggy-genie` (Node 22, port 3000) and `cloudflared-twiggy` (outbound-only Cloudflare tunnel → public HTTPS, no inbound ports).
- Both services are `enabled` (auto-start on reboot). `twiggy-url` on the instance prints the current public URL.
- Env via `.env` (gitignored, 400, service-user only). `.env.example` documents every variable.
- Health: `GET /health` (status + sandbox ping + tool list). Per-user audit: `GET /audit` with a bearer token.
