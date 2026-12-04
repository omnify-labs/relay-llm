# RelayLLM

Node and Worker responses expose `Server-Timing` metrics `relay_headers`
(application ingress to response headers), `relay_pre_upstream` (ingress to provider
dispatch) and `upstream_headers` (provider dispatch to provider headers). These are
not first-token or full-generation timings. `x-relay-runtime`, `x-relay-country`
and the existing `x-relay-request-id` are CORS-exposed; detailed browser resource
timings are allowed via `Timing-Allow-Origin`. Country is Cloudflare request metadata
(or `CF-IPCountry` behind the trusted Node ingress), with `unknown` on missing data.
Cloudflare country/colo describes the observed network route, including VPNs.
Headers return without consuming the provider stream. `/health` is uncached and
never checks billing or calls a provider. Structured `relay_headers` logs carry
the server request ID and a validated diagnostic `clientRequestId` when supplied.
Existing billing `latency_ms` and token/cost accounting keep their original meaning.
The Dassi extension reports the client side through its existing GA4 pipeline;
see [the timing contract](https://github.com/omnify-labs/dassi/blob/main/docs/relay-latency.md).

The Cloudflare edge MVP forwards managed Gemini and DeepSeek calls directly from a
global Worker to each provider, preserving native request/response bytes.
The staging prototype uses a durable account counter to remove the central billing
read from warm requests, with background ledger settlement and bounded snapshot refresh.
See [edge deployment and validation](docs/cloudflare-edge.md) for setup, nonlive
tests, real-provider smoke tests, and regional comparisons: `pnpm benchmark:relay`
for a fixed sample or `pnpm benchmark:soak` for a sustained 10–20 minute session
with connection reuse and streaming-stall measurements. The sustained runner uses
the pinned Undici development dependency. The existing Node deployment remains available.
The Paid retest completed 20 minutes each from Singapore and Hong Kong, with 714
measured requests. A 1,000 ms CPU cap and the native Google Cloud global Gemini route
produced no CPU-limit failures or regional rejections. DeepSeek's median paired
first-answer gains were 15% and 24%; Gemini Flash varied and Flash-Lite was slower.
Hong Kong had no failures; Singapore had four edge and two current-relay TCP resets.
This remains staging-only. Temporary Google credentials and test VMs were removed;
production credential renewal and the remaining reliability issues need resolution.

LLM proxies like LiteLLM and Portkey translate your requests between provider formats. This works fine for simple chat completions. **It breaks tool calling.**

## The problem

When a proxy translates Anthropic's tool call format to OpenAI's (or vice versa), it parses, restructures, and re-serializes every tool call. This causes real corruption:

**Parallel tool calls get merged into invalid JSON** ([LiteLLM #10034](https://github.com/BerriAI/litellm/issues/10034), [Portkey #1275](https://github.com/Portkey-AI/gateway/issues/1275)):

```json
// What the LLM returned (3 separate tool calls):
[
  {"function": {"arguments": "{\"location\": \"San Francisco\"}", "name": "get_weather"}},
  {"function": {"arguments": "{\"location\": \"Tokyo\"}", "name": "get_weather"}},
  {"function": {"arguments": "{\"location\": \"Paris\"}", "name": "get_weather"}}
]

// What the proxy delivered (two objects smashed together, invalid JSON):
[
  {"function": {"arguments": "{\"location\": \"San Francisco\"}{\"location\": \"Tokyo\"}", "name": "get_weather"}},
  {"function": {"arguments": "{}", "name": "get_weather"}}
]
```

Your agent retries. And retries. And retries. 3-5x wasted LLM calls per corrupted response.

**`arguments` returned as object instead of string** ([Portkey #768](https://github.com/Portkey-AI/gateway/issues/768)). **Tool result messages reordered, breaking Anthropic's API** ([Portkey #980](https://github.com/Portkey-AI/gateway/issues/980)). **Role field concatenated 13 times during streaming** ([LiteLLM #12616](https://github.com/BerriAI/litellm/issues/12616)).

These aren't edge cases. They're the natural consequence of parsing and reconstructing structured data across incompatible schemas.

## How RelayLLM is different

RelayLLM never touches your payload. The entire proxy guarantee fits in 3 lines:

```typescript
// src/proxy/handler.ts — the request body is never parsed
const body = c.req.raw.body;
const response = await fetch(upstreamUrl, { method, headers, body });
return new Response(response.body, { status, headers });
```

No `JSON.parse`. No schema mapping. No reconstruction. Bytes in, bytes out.

```
LiteLLM / Portkey:
  App (OpenAI format) --> parse --> transform --> Provider --> transform back --> App
                           ^^ tool calls get JSON.parse'd, restructured, JSON.stringify'd

RelayLLM:
  App (native format) --> RelayLLM --> OpenAI / Anthropic / Google / DeepSeek / ...
                |
                +-- 1. Validates JWT (Supabase, Auth0, Firebase, any HS256)
                +-- 2. Checks per-user budget (fail-closed)
                +-- 3. Forwards request AS-IS (raw bytes, zero parsing)
                +-- 4. Streams response AS-IS (byte-for-byte)
                +-- 5. Extracts token usage (async, never blocks response)
                +-- 6. Logs usage to Postgres
```

The trade-off is explicit: you send requests in each provider's **native format**. You get back their **native response**. Nothing is translated, nothing is corrupted.

**What RelayLLM does:**
- Authenticates users (JWT -- works with Supabase, Auth0, Firebase, any HS256 issuer)
- Enforces per-user budgets (fail-closed -- DB error = reject request)
- Forwards requests byte-for-byte to the provider
- Streams responses byte-for-byte back to the client
- Extracts token counts asynchronously (never blocks the response)
- Prices each request in exact integer micro-USD (BigInt multiply-adds, one floor
  division at the µ$ digit), then adds that exact amount to the ledger. Rounding
  happens once, at the µ$ floor, in the user's favor -- never the house. (On the
  legacy NUMERIC(10,4) `spend` column, before the widening migration, the stored sum
  is rounded half-up to $0.0001 per write -- still accumulating, mildly house-favoring
  by <$0.0001/request until the migration lands.)
- Logs usage to Postgres

**What RelayLLM does NOT do:**
- Parse, modify, or reconstruct request bodies
- Translate between API formats (OpenAI <-> Anthropic <-> Google)
- Touch tool calls, function parameters, or message content
- Buffer responses before sending

## How RelayLLM compares

|               | RelayLLM | Portkey | LiteLLM | OpenRouter |
|---------------|-------|---------|---------|------------|
| **Input format** | Native provider format | OpenAI format | OpenAI format | OpenAI format |
| **Request body** | Forwarded as raw bytes | Parsed + transformed | Parsed + transformed | Parsed + transformed |
| **Response body** | Streamed byte-for-byte | Reconstructed to OpenAI format | Reconstructed to OpenAI format | Reconstructed to OpenAI format |
| **Tool calls** | Untouched | JSON.parse/stringify both directions | JSON.parse/stringify both directions | JSON.parse/stringify both directions |
| **Architecture** | Reverse proxy (nginx-like) | Translation gateway | Translation gateway | Translation gateway |

## Who should use RelayLLM

**Use RelayLLM if:**
- You're building AI agents with tool use / function calling
- You talk to multiple providers in their native formats
- You need per-user billing without a translation layer in between
- You've been burned by proxy-induced tool call corruption

**Use LiteLLM or Portkey instead if:**
- You want one unified API format across all providers
- You don't use complex tool calling
- Format translation trade-offs are acceptable for your use case

## Supported Providers

| Provider | Route | Upstream |
|----------|-------|----------|
| OpenAI | `/v1/openai/**` | `api.openai.com` |
| Anthropic | `/v1/anthropic/**` | `api.anthropic.com` |
| Google | `/v1/google/**` | `generativelanguage.googleapis.com` |
| DeepSeek | `/v1/deepseek/**` | `api.deepseek.com` |

Provider registration includes `src/proxy/providers.ts`, the authenticated route
in `src/index.ts`, environment validation, and usage/pricing coverage. RelayLLM
forwards native request and response bytes without format translation.

### Dassi Pro / DeepSeek V4.1 Flash

Provision `DEEPSEEK_API_KEY` in the server environment before deploying this
version; startup validation requires it. The current SSH/Docker deployment reads
`/srv/relay-llm/.env` on the Relay host. The DeepSeek account also needs a funded
API balance. Clients use their existing managed JWT
at `POST /v1/deepseek/chat/completions` with model `deepseek-flash`. The provider
key stays on the server. Dassi Pro requires an active paid subscription (including
Lite); trial and credit-only accounts receive HTTP 403. Relay checks the shared
`public.has_paid_subscription(uuid)` policy on every DeepSeek request before
budget admission, so a cached run cannot bypass a downgrade. Database failures
return HTTP 503. Existing authentication and credit enforcement still apply.

Apply Dassi's `20260927000100_paid_model_access.sql` migration before deploying
the paid-access gate. It grants execution to server callers only and is also
used by the model-list endpoint. No credit-balance threshold is used for access.

A member holding a seat in a Dassi team workspace draws from that workspace's
shared budget. The budget check and the charge both resolve the payer through
Dassi's `public.billing_account_id(text)`: the workspace id for a seat holder,
otherwise the user's own id. `usage_logs.user_id` stays the person who made the
request; `usage_logs.billing_account_id` records whose budget paid. Admin budget
endpoints take that account id, so `/admin/users/<workspace id>/budget` sets a
workspace pool. Apply Dassi's `20260930000100_workspace_seats.sql` and the
matching `docs/schema.sql` step before deploying.

A workspace owner can set a monthly limit per member. The budget check calls
Dassi's `public.workspace_member_blocked(text)` and answers HTTP 402
`Member limit reached` when the member is at their limit and the pool still has
budget; an empty pool still answers `Budget exceeded`. `recordUsage` advances the
member's monthly counter with `public.workspace_member_charge(text, numeric)` in the
same statement that charges the pool, only when the usage row was inserted. Apply
Dassi's `20261001000200_workspace_member_caps.sql` before deploying.

Usage accounting reads `prompt_cache_hit_tokens` for cache discounts and bills
`completion_tokens` once, including reasoning. Dassi Pro uses a fixed managed
tariff: $1.50/M uncached input, $0.006/M cached input, $1.20/M output. Off-peak
provider discounts are not passed through. The tariff is explicit in
`src/billing/litellm-pricing.ts` and survives provider price-table syncs.

Google response IDs `gemini-4-argon`, `3.1-flash-lite-05-2026`, and
`gemma-4-31b-it` resolve through the aliases in the same pricing module. Argon
uses the vendored Google rates, including its cached-input discount; Flash Lite
uses the `gemini-3.1-flash-lite` entry; Google-hosted Gemma 4 is priced at zero.
The Argon rates imported on 2026-11-10 are Google's promotional $2/M input,
$10/M output and $0.10/M cached input through 2026-11-30; the daily pricing sync
tracks later provider changes. See [Google's pricing](https://ai.google.dev/gemini-api/docs/pricing).

Deploy Relay before the companion Dassi model-list function and extension.
Verify a real authenticated streamed tool-call conversation and its usage log
before customer activation.

## Quick Start

```bash
git clone https://github.com/your-org/relay-llm.git
cd relay-llm
cp .env.example .env    # add your provider API keys + JWT secret
pnpm install && pnpm dev
```

Or with Docker:

```bash
docker compose up
```

Health check:

```bash
curl http://localhost:8080/health
# {"status": "ok"}
```

## Usage

Requests use the provider's native format. RelayLLM just forwards them.

```bash
# OpenAI
curl http://localhost:8080/v1/openai/v1/chat/completions \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hello"}]}'

# Anthropic
curl http://localhost:8080/v1/anthropic/v1/messages \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"model": "claude-sonnet-4-5", "max_tokens": 1024, "messages": [{"role": "user", "content": "Hello"}]}'

# Google
curl http://localhost:8080/v1/google/v1beta/models/gemini-2.0-flash:generateContent \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"contents": [{"parts": [{"text": "Hello"}]}]}'
```

## Configuration

```bash
# Provider API keys (server-side only, never exposed to clients)
OPENAI_API_KEY=sk-...
DEEPSEEK_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GOOGLE_API_KEY=AIza...

# JWT validation (any HS256 secret — works with Supabase, Auth0, Firebase, etc.)
JWT_SECRET=your-jwt-secret

# Admin API secret (generate with: openssl rand -hex 32)
RELAY_ADMIN_SECRET=your-admin-secret

# Database
DATABASE_URL=postgresql://user:password@host:5432/dbname

# Server
PORT=8080

# Sliding idle window (ms) for an admitted run — refreshed on each call, so it only
# lapses after the run goes quiet. Backstop for a lost end signal (see "Budget
# enforcement is per-run"); the normal reclamation is POST /v1/runs/:runId/end.
RUN_ADMISSION_TTL_MS=1800000
```

## Managed-model allowlist

A relay JWT is an ordinary Dassi (Supabase) session token, so any signed-up account
can call relay directly. Relay forwards only what Dassi's managed lineup calls:
Google `models/{gemini-3.8-flash|gemini-3.5-flash-lite}:{generateContent|streamGenerateContent}`
and the paid-only DeepSeek route. Every other model or endpoint, and all OpenAI and
Anthropic routes, return 403 before budget admission. Adding a model to the Dassi
lineup (`get-available-models`) requires adding it to `MANAGED_GOOGLE_MODELS` in
`src/proxy/model-allowlist.ts` and deploying relay first.

## Budget enforcement is per-run

Budget is gated **once per agent run**, not on every LLM call. A run is identified by
the `X-Dassi-Run-Id` header; the first call carrying a new run id is checked against
the user's spend, and if there is budget left the run is *admitted* — its remaining
calls skip the budget check, even as spend crosses the limit.

This exists so a multi-step task is never cut off half-finished. Per-call enforcement
meant a user whose credit ran out mid-task got a 402 on the next call and lost the
run's partial work. Now the "out of credit" stop lands at a **task boundary**: the
*next* run's first call is refused, before any visible work.

A **paid** run continues to completion regardless of how much it spends. A **free/trial**
run (plan base ≤ $10) may overshoot by at most `TRIAL_RUN_OVERRUN_USD` ($2, 200 credits):
every one of its calls is re-checked against budget + $2, so the crossing task usually
finishes while a runaway loop still stops. The ceiling is on the account's total spend, so
concurrent trial runs share it. Spend is recorded on every call, and only the *following*
run is refused once spend reaches the budget.

A run stays admitted until it ends. Two reclamation paths:

- **End signal (primary).** The extension calls `POST /v1/runs/:runId/end` when the
  agent run completes, dropping that run's admission at once so the user's next run is
  gated immediately. Scoped to the caller's own `userId`; idempotent.
- **Keepalive.** While a run is blocked on a human (approval card, `ask_user`) it makes
  no LLM calls, so the extension's approval heartbeat posts `POST /v1/runs/:runId/keepalive`
  (every 60 s) to slide the window. It only refreshes an existing admission — it never
  admits — so it cannot bypass the gate.
- **Idle window (backstop).** `RUN_ADMISSION_TTL_MS` (default 30 min) is a *sliding*
  window refreshed on every admitted call and every keepalive — so a live run is never
  cut off, however long or costly. It lapses only after a run goes quiet (e.g. a browser
  crash that never sent the end signal). **Invariant:** it must exceed the longest
  *silent* pause of a live run — one tool call (5-min proxy-tool/REPL budget) plus a
  streamed reply. Never run it near 5 min in production: that re-gates runs mid-task.

Other bounds:

- **8 concurrent admitted runs per user.** Beyond that, runs keep per-call gating.
  `runId` is client-supplied, so this caps the memory an attacker can pin.
- **Admin writes revoke immediately.** `PUT /users/:user_id/budget` and
  `DELETE /users/:user_id` drop the user's admissions, so lowering or zeroing a budget
  takes effect on the user's very next call.

Paid runs have no overspend *amount* cap: an admitted paid run may finish over budget by
whatever it spends before it ends. Free/trial accounts are capped at budget +
`TRIAL_RUN_OVERRUN_USD`, because free signups are cheap to mass-produce.

Requests **without** an `X-Dassi-Run-Id` header keep per-call enforcement unchanged, so
older clients are unaffected.

**Limitations.** Admission state is in-memory and single-instance: a restart clears it,
so an in-flight over-budget run can be re-checked and refused. Running more than one
relay instance would need a shared store (e.g. Redis) or admission will be inconsistent
across instances.

## Admin API

Manage user budgets via the Admin API, protected by `RELAY_ADMIN_SECRET`:

```bash
# Set a user's budget ($25.00)
curl -X PUT http://localhost:8080/admin/users/user-uuid/budget \
  -H "Authorization: Bearer $RELAY_ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"budget": 25.00}'

# Reset spend (e.g., monthly renewal)
curl -X PUT http://localhost:8080/admin/users/user-uuid/budget \
  -H "Authorization: Bearer $RELAY_ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"budget": 25.00, "reset_spend": true}'

# Remove a user
curl -X DELETE http://localhost:8080/admin/users/user-uuid \
  -H "Authorization: Bearer $RELAY_ADMIN_SECRET"

# `budget` is the PLAN base. Purchased credit (below) is kept on top of it on every
# write, and reset_spend first draws the over-base spend down from those purchases —
# so a renewal, tier change or cancellation never wipes credit the user paid for.

# Add purchased credit ($10.00) — exactly once per idempotency key
curl -X POST https://relay.example.com/admin/users/USER_ID/budget/increment \
  -H "Authorization: Bearer $RELAY_ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"delta_cents": 1000, "idempotency_key": "pi_3XyZ..."}'
# → {"user_id":"USER_ID","applied":true,"budget":60,"spend":50.0214}
# A replayed key returns applied:false with the current ledger and adds nothing.
```

## Design Principles

1. **Never touch the payload** -- request and response bodies forwarded as raw bytes
2. **Never block the stream** -- usage extraction runs async on a tee'd copy
3. **Fail closed on budget** -- DB error on budget check = reject (prevent runaway spend)
4. **Fail open on logging** -- logging failure = request still succeeds
5. **One key per provider** -- RelayLLM holds API keys; clients authenticate with JWT

## Architecture

```
src/
  index.ts              # Server entry (Hono)
  proxy/
    handler.ts          # Byte-for-byte request forwarding + SSE streaming
    providers.ts        # Provider route config + upstream mapping
  auth/
    jwt.ts              # JWT validation middleware
  admin/
    handler.ts          # Budget management endpoints
    middleware.ts       # Admin secret auth
  billing/
    budget.ts           # Per-run budget admission (gate once at run start)
    run-admission.ts    # In-memory admitted-run store (TTL + per-user cap)
    usage.ts            # Async token usage logging
    pricing.ts          # calculateCostMicroUsd (integer µ$ billing path) + display wrapper
  db/
    client.ts           # Postgres connection
    queries.ts          # Usage + budget queries
  config/
    env.ts              # Environment variable validation
```

## Deploy

```bash
# Ensure the LiteLLM pricing submodule is checked out (provides the price table baked into the image)
git submodule update --init --depth 1 vendor/litellm

# Build and deploy to Cloud Run
docker build -t gcr.io/YOUR_PROJECT/relay-llm .
docker push gcr.io/YOUR_PROJECT/relay-llm

gcloud run deploy relay-llm \
  --image gcr.io/YOUR_PROJECT/relay-llm \
  --region us-central1 \
  --timeout 3600 \
  --memory 256Mi \
  --cpu 1
```

Set env vars via Cloud Run console or `--set-env-vars`. Never put API keys in CLI commands.

## Monitoring

**Auth-drift monitor** (`.github/workflows/auth-drift-monitor.yml`) runs every 15 minutes and verifies the relay still validates JWTs signed with the expected upstream secret. If the relay's `JWT_SECRET` ever drifts from the issuer's signing secret (a bad deploy, or an upstream secret rotation the relay didn't pick up), **every authenticated request would 401** — a total outage that the unauthenticated `/health` check cannot detect. On failure it alerts via Slack.

`scripts/probe-auth.sh <relay-base-url>` is the underlying check: it mints a short-lived HS256 token signed with `PROBE_SIGNING_SECRET` and confirms the relay accepts the signature (a budget rejection / `403` still means auth passed; only `401` means drift). Exit codes: `0` healthy, `1` drift, `2` unreachable.

Required GitHub secrets:

| Secret | Purpose |
|--------|---------|
| `RELAY_PROBE_JWT_SECRET` | The expected HS256 signing secret (must match the issuer). Update this whenever the upstream secret is rotated. |
| `SLACK_WEBHOOK_URL` | Incoming webhook the failure alert posts to. |

## License

AGPL-3.0 — see [LICENSE](LICENSE).

## Community

Join the [Discord](https://discord.gg/h82Y8rk4) for questions, discussion, and support.

### Upstream content encoding

Relay requests `Accept-Encoding: identity` from providers. Browser clients can advertise zstd, while the deployed Node 22 fetch transport cannot decode it; forwarding that negotiation let browser tasks succeed while the server-side usage parser saw compressed bytes and recorded no charge. Provider request/response payloads remain unchanged, and usage is still extracted only from the tee copy.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.


Paid-cycle resets use `POST /admin/users/:id/budget/reset` with
`{ budget, idempotency_key }`. Relay records the receipt in the same transaction
as its plan base, purchased-credit draw-down and spend reset. A replay returns
`applied: false` and preserves the current plan and accumulated usage. The
existing absolute budget and purchase endpoints keep their contract.

For the unpublished pricing/payment change, apply the additive
`budget_reset_receipts` section of `docs/schema.sql`, then deploy this Relay
endpoint **before** the Dassi webhook starts using it. The table has RLS and no
client write grants. Neither this branch nor its schema has been deployed.


### Redeemed membership budget transitions

`POST /admin/users/:user_id/budget/redemption` requires the existing admin bearer
secret and `{budget, code_id, phase}`. `activate` accepts a positive plan base;
`end` accepts zero. Relay verifies the claimed managed month card, owner and
current period inside the same transaction as the existing purchased-credit
ledger and cycle receipt. Account, card and budget locks precede a wall-clock
eligibility check. A delayed activation after expiry/revocation returns 409
without changing the allowance. Current replacement membership or funded
personal subscription protects its budget and accumulated spend during
old-card cleanup. Workspace membership blocks activation but does not retain an
expired personal allowance; its separate pool is never mutated. Responses identify `protocol: "redemption.v1"`, a canonical
receipt key, `applied` and `protected`.

This endpoint requires Dassi's `20261119000100_redemption_codes.sql` foundation;
keep Dassi's `REDEMPTION_ENABLED` disabled until that migration and this endpoint
are deployed. Older Relay versions return 404 on the new route before any write.
The generic Stripe reset endpoint and purchase ledger remain shared. No changes
to provider passthrough or Worker code are required.

`pnpm test:redemption-database` uses `TEST_DATABASE_URL` on loopback only, creates
its own database, tests actual locks and ledger writes, and drops that database.
CI uses `self-host-digital-ocean` with a private Docker daemon and disposable
PostgreSQL; fork PR jobs are excluded from the trusted runner, and comment-triggered
assistant jobs require an owner, member or collaborator. Grant this
repository access to the runner group before expecting these jobs to start.

### Lifetime redemption credits

`POST /admin/users/:user_id/budget/redemption-credit` uses the same admin secret.
Send `{code_id, phase: "grant" | "revoke"}`; phase defaults to `grant`. Relay derives
both amount and payer from immutable Dassi lifetime/BYOK batch terms. One Dassi
credit is one USD cent. A team code funds its workspace once; it never changes
its owner's personal trial. A personal gift clears only an unfunded trial and
records its paid marker in the same transaction as the purchased-credit ledger.

Responses carry `protocol: "redemption-credit.v1"`, `account_id`, `applied` and the
canonical receipt key. Retrying after a lost acknowledgement does not refill
spent credit. Revocation settles FIFO usage and removes only the gift's unused
remainder; a separate end receipt protects later purchases from replay. Active
gifts cannot be revoked, and ended gifts cannot be granted or revived after an
end receipt. No provider forwarding or Worker behavior changes.

Deploy Dassi's `20261123000100_redemption_credits_and_seats.sql` before this
endpoint. Keep redemption disabled until both services are ready and a sandbox
claim/retry/invite/revoke has passed. This PR does not deploy either service.

Personal gift settlement intentionally clears unfunded trial spend/overrun, while
usage logs retain history. Revocation keeps the paid marker and does not restore
a free trial. If a grant response is lost and the code ends before retry, grant
returns 409; the caller must reconcile the ended code through `revoke` instead.
Every personal grant acknowledgement (including replay) invalidates local trial
admissions. Admission invalidation remains process-local, as with existing admin
budget writes; this endpoint does not change the production scaling policy.

### Production managed-model region gate

Software/BYOK licenses and gifted balances redeem globally. The production Node
entrypoint sits behind `deploy/nginx.conf`: requests to all four managed provider
routes are denied from an unknown country before reaching the provider.
Production currently explicitly sets `MANAGED_UNAVAILABLE_COUNTRIES` to an empty
string, so this gate must not add a CN exclusion from the application default.
Known CN addresses remain eligible under that deployed policy.
Health, admin and run-end routes remain available. BYOK requests go directly to the
user's configured provider and do not pass through Relay. For direct requests, country is resolved from Nginx's connection peer. For the
existing Cloudflare-proxied domain, CF-IPCountry is accepted only from the
published Cloudflare peer CIDRs; a missing/invalid country fails closed. All
other clients' forwarded-IP headers are ignored. An unexpected CF-IPCountry
from an untrusted peer is rejected, so newly added Cloudflare ranges fail closed
until their configuration is reviewed. Keep the container
ports bound to loopback and refresh the reviewed Cloudflare ranges from
https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 when changed.

Install Ubuntu `libnginx-mod-http-geoip2` and `python3-maxminddb`, then install the
[canonical Dassi country updater](https://github.com/omnify-labs/dassi/blob/6c9980a6b54e50d670109ee2313add2d97b16be7/scripts/update-billing-country.py)
and its daily timer. It installs and verifies `/usr/share/GeoIP/dassi-country.mmdb`.
Deploy the Nginx file to `/srv/relay-llm/nginx.conf` (the path consumed by deploy.sh),
run `nginx -t`, and reload. A missing module/database fails configuration validation.
Before changing country exclusions, compare the explicit production value of
Dassi's `MANAGED_UNAVAILABLE_COUNTRIES`, not just its source-code fallback.
The Cloudflare Worker is staging-only and is not a production alternative to this
ingress. Its promotion requires an equivalent trusted country gate.

`node --test scripts/managed-region.test.mjs` tests the production Nginx routing
and gate in disposable Docker, with synthetic country lookup results. No model
requests or real credits are consumed.

Use the disposable Docker Nginx test for routing validation. A standalone Nginx
master on the production host must use its own PID, logs and all five temp paths
(`client_body`, `proxy`, `fastcgi`, `uwsgi`, `scgi`); never share `/var/lib/nginx`.
Even `nginx -t -c ...` can change ownership of configured cache directories.
The normal `nginx -t` command uses the production config and worker identity.

AppSumo lifetime licenses reuse the guarded redemption-credit endpoint with an
`appsumo-credit.v1` acknowledgement. The database migration is owned by Dassi.
All license versions keep a stable root code and workspace payer. Gift receipts
record cumulative tier differences: upgrade grants the missing credit, while
downgrade/re-upgrade never refill spent credit. Final revocation removes only
unused AppSumo gifts through the shared FIFO/subcent revoker. Financial markers
commit with the ledger transaction. Pending tier changes and refunds invalidate
admissions for the owner and historical workspace members, including removed seats.
Run `pnpm test:redemption-database` for concurrent grants, refunds and purchase
preservation, alongside the existing typecheck, lint and unit tests.

### Indian free registrations without run grace

After Dassi's regional grant migration is applied, `user_billing.free_credit_policy`
identifies the `india_50_strict` cohort. Unpaid accounts in this cohort receive no
run overrun: every model request, including an admitted run, checks the current
balance. A 402 `Budget exceeded` uses the extension's existing upgrade UI. Purchased
credits raise the usable balance normally; active paid plans retain existing paid
admission behavior. Other accounts retain their existing grace policy. The strict
free policy applies only when the actor pays from their own personal balance,
never a workspace pool. Node and both edge paths use this same rule.

Deploy dependency: apply Dassi migration `20261201000100_india_free_credit_policy.sql`
before deploying this Relay revision (budget reads fail closed if the column is
missing). Deploy Relay before activating new grants with Dassi's
`INDIA_FREE_CREDITS_START_AT`. The staging Worker's SQL admission migration also
needs reapplying when using that path. A model response already in flight is fully
settled; this removes the extra $2 grace, not per-token streaming overshoot.
