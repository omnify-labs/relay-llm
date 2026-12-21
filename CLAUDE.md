# CLAUDE.md

This repository hosts **Relay LLM** — a thin, transparent LLM proxy that forwards requests directly to providers (OpenAI, Anthropic, Google) with zero format translation. Built with TypeScript, Hono, and deployed on Cloud Run.

The Cloudflare Worker MVP in `src/worker/` serves managed Gemini and DeepSeek routes.
It shares native passthrough/usage parsing with Node. The staging prototype keeps run
admission and local debits in one SQLite Durable Object per payer, refreshes account
snapshots through uncached Hyperdrive, and settles usage through Cloudflare Queues. See
`docs/cloudflare-edge.md` for deployment and testing. The Worker entrypoint has a default
export because Cloudflare requires it; reusable modules keep named exports.
The Worker requires Paid CPU limits for sustained streams. Its optional Google Cloud
global Gemini route uses expiring staging credentials; see the evaluation limitations
in the edge guide. Google usage includes visible output plus billable thinking tokens.

The edge prototype tests a bounded 30-second external-policy update window; this is
not approval to change the production immediate-revocation policy described below.

## Project Awareness & Context
- **Always check the project structure** at the start of a new conversation to understand the architecture, patterns, and conventions in use.
- **Never assume missing context**. Ask questions if requirements are unclear or contradict existing code.
- **Always confirm file paths and module names** exist before referencing them in code or tests.
- **Never hallucinate libraries or functions** – only use known, verified packages documented in package.json.

## Core Development Philosophy

### Zero Format Translation (Sacred Rule)

**Approved exception (2026-12-13):** `src/proxy/google-deepseek/` translates the
explicit legacy Dassi Gemini generation routes to DeepSeek Flash. The user approved
this server-only migration so installed clients need no update. It is opt-in through
`GOOGLE_DEEPSEEK_USERS` (pilot UUIDs or `*`). Authentication and budget admission
remain upstream of translation; billing observes original DeepSeek bytes and records
the actual provider/model. All other native routes retain the rules below. Do not
extend this exception to arbitrary providers or log translated content.

- **NEVER parse, modify, or reconstruct request bodies.** The proxy forwards raw bytes to the upstream provider.
- **NEVER parse, modify, or reconstruct response bodies.** Stream responses byte-for-byte back to the client.
- The ONLY place we read response content is for **async token usage extraction** — and this is done on a tee'd copy, never on the client stream.
- This rule exists because format translation causes tool call corruption. LiteLLM, One-API, CoAI, and Plano all break tool calls by translating between API formats. Relay does not.

### Fail-Closed on Budget, Fail-Open on Logging
- If the budget check DB query fails → **reject the request** (prevent runaway spend)
- If usage logging fails → **request still succeeds** (log async, don't block)
- Never sacrifice billing safety for availability. "Billing safety" means **fully
  accounted spend with the gate enforced at run boundaries** — not a hard per-call
  ceiling: an admitted run may go past the budget by a bounded allowance (below).

### Budget is enforced per run, not per call
- A run is admitted **at its first call** (identified by `X-Dassi-Run-Id`), and only
  while spend is under budget. Its later calls are re-checked against budget **plus an
  allowance**, so a multi-step task is not cut off the moment credit runs out. The "out
  of credit" stop lands at the next run's first call, a clean task boundary.
- This is a **deliberate** trade-off, not a hole in the rule above. Spend is still
  recorded on **every** call (fully accounted, still fail-closed on a DB error). An
  admitted **paid** run may take the account up to `PAID_RUN_OVERRUN_USD` ($10) past its
  budget; a **free/trial** account (plan base ≤ $10) up to `TRIAL_RUN_OVERRUN_USD` ($2).
  The allowance is on the account's total spend, so the crossing task can finish while a
  run that never ends stops. The run id is client-chosen: no allowance may be unbounded.
  Exception: new Indian free grants with `india_50_strict` have zero overrun and
  stop mid-run at the next model call; active paid plans retain the paid policy.
- A run stays admitted until it ends. Reclamation: the extension's explicit end signal
  (`POST /v1/runs/:runId/end`, primary — drops the admission at once) and a **sliding**
  idle window (`RUN_ADMISSION_TTL_MS`, refreshed on every admitted call — an active run
  is never cut off; it only lapses after the run goes quiet, e.g. a lost end signal).
  Plus a per-user concurrent-admission cap and immediate revocation on admin budget writes.
- Requests **without** `X-Dassi-Run-Id` keep strict per-call enforcement (older clients).
- See `src/billing/run-admission.ts`, `budget.ts`, and README → "Budget enforcement is
  per-run".

### Type-Safe, Modular Boundaries
- Type everything (requests, responses, configs). Use strict TypeScript — no `any` unless absolutely necessary with a comment explaining why.
- Keep modules small and single-purpose. Each file in `src/` has one job.
- Use named exports. No default exports.

### Security First
- Provider API keys are **server-side only** — never in responses, logs, or error messages.
- Client authenticates via JWT — never sees provider keys.
- Request/response bodies are **never logged** (privacy). Only metadata: tokens, model, timestamp, latency.
- Redact secrets before any `console.log`.

## Code Structure & Modularity

### Layout
```
src/
  index.ts              # Server entry point (Hono)
  proxy/
    handler.ts          # Request forwarding + SSE streaming passthrough
    providers.ts        # Provider route config + upstream URL mapping
  auth/
    jwt.ts              # JWT validation middleware (HS256)
  admin/
    handler.ts          # Budget management endpoints (PUT/DELETE)
    middleware.ts       # Admin secret auth (timing-safe)
  billing/
    budget.ts           # Per-run budget admission middleware (gate once at run start)
    run-admission.ts    # In-memory admitted-run store (TTL + per-user cap)
    usage.ts            # Async token usage logging with retry
    pricing.ts          # Model pricing table; calculateCostMicroUsd (integer µ$ billing path)
  config/
    env.ts              # Environment variable loading + validation
  db/
    client.ts           # Postgres connection (postgres.js)
    queries.ts          # Usage log inserts, budget queries
  __tests__/
    *.test.ts           # Unit tests (Vitest)
scripts/
  test-local.sh         # Integration test script (curl-based)
docs/
  requirements.md       # Full requirements + architectural decisions
  schema.sql            # Database migration
```

### Size & Structure Guidelines
- **Never create a file longer than 500 lines of code**. Keep files ≤ 400 lines, functions ≤ 40 lines. Split before it gets hard to scan.
- **Organize code into clearly separated modules**, grouped by feature or responsibility.
- Use named exports. No barrel files — explicit imports only.

## Coding Standards
- Use `pnpm` as the package manager.
- Format with Prettier (2 spaces, 100 char line width).
- Use `async/await` everywhere. No callbacks.
- **Write JSDoc comments for every exported function** describing parameters, return types, and purpose.
- **Comment non-obvious code** and ensure everything is understandable to a mid-level developer.
- When writing complex logic, **add an inline `// Reason:` comment** explaining the why, not just the what.

## Build & Tooling
- Node.js ≥ 20. Use `pnpm`.
- `tsup` bundles the server; output targets `es2022`.
- Key scripts:
  ```bash
  pnpm install            # install dependencies
  pnpm dev                # run server in watch mode (tsx)
  pnpm build              # production build (tsup)
  pnpm start              # run production build
  pnpm typecheck          # tsconfig strict mode verification
  pnpm lint               # eslint verification
  pnpm test               # unit tests (Vitest)
  pnpm test:worker        # actual workerd runtime, mocked external I/O
  pnpm test:database      # disposable local PostgreSQL integration tests
  pnpm test:redemption-database # actual membership locks and budget ledger
  pnpm build:worker      # dry-run Worker bundle
  pnpm test:live          # explicit staging URL/credentials, real provider calls
  ```
- Keep `tsconfig.json` strict. Enable `noImplicitAny`, `strictNullChecks`, `moduleResolution: "bundler"`.
- Use `.env` for local development. Never commit secrets. Document required keys in `.env.example`.

## Testing & QA

- CI for pull requests uses `self-host-digital-ocean`; never fall back to GitHub-hosted runners without explicit approval. Tests start a private Docker daemon and remove it at job completion. Fork PRs do not run on the trusted host.
- **Always create unit tests for new features** (functions, modules, middleware).
- **After updating any logic**, check whether existing unit tests need to be updated.
- **Unit tests**: Place in `src/__tests__/` using Vitest. Co-locate integration tests in `scripts/`.
- **Test coverage should include**:
  - At least 1 test for expected use case
  - At least 1 edge case test
  - At least 1 failure/error case test
- **Smoke checklist** (run before PR merge):
  1. `pnpm typecheck` passes
  2. `pnpm lint` passes
  3. `pnpm test` — all unit tests pass
  4. `pnpm build` — production build succeeds
  5. `./scripts/test-local.sh <jwt>` — integration tests pass against all 3 providers

## Debugging & Observability
- Use structured `console.log`/`console.error` with `[Relay]` prefix.
- Log every request with: `user_id`, `provider`, `model`, `latency_ms`, `status`, `tokens`.
- Never log request/response bodies.
- Use `x-relay-request-id` header for request tracing.

## Deployment
- **Target: Google Cloud Run** (or any container platform with long-lived connections).
- Docker multi-stage build: `node:22-slim` for builder + runner.
- Cloud Run config: `--timeout 3600 --memory 256Mi --cpu 1`.
- Scale to zero enabled (cost efficiency).

## GitHub Flow Workflow

main (protected) ←── PR (squash merge only) ←── feature/your-feature

1. `git checkout main && git pull origin main`
2. `git worktree add .worktrees/<name> -b feature/<feature-name>` (or `git checkout -b feature/new-feature`)
3. Make changes + run `pnpm lint && pnpm typecheck && pnpm test`
4. `git push origin feature/new-feature`
5. Open PR → review → **squash & merge via GitHub UI or `gh pr merge --squash`**

### Merge Rules
- **NEVER push directly to main.** All changes must go through a PR with squash merge.
- **NEVER merge PRs via command line** (`git merge`). Always use GitHub's squash merge button or `gh pr merge --squash`.
- **NEVER use `git rebase` or `git merge` locally to integrate feature branches into main.**

### Commit Messages
- Do not add `Co-Authored-By` lines to commit messages.

## Search Command Requirements

**Always prefer ripgrep (`rg`) when searching the codebase.**

```bash
# ❌ Avoid
grep -r "pattern" .

# ✅ Use
rg "pattern"
```

## Task Management
- **Create task lists** for complex multi-step tasks to track progress.
- **Mark tasks as completed immediately** after finishing them.
- **Add newly discovered sub-tasks or TODOs** during development.

## Important Notes
- Never guess. Ask for clarification when requirements conflict or are unclear.
- Keep this CLAUDE.md updated when tooling, commands, or architecture changes.
- Always run `pnpm typecheck` and `pnpm lint` prior to opening a PR.
- **Never delete or overwrite existing code** unless explicitly instructed to.
- **Update README.md** when new features are added, dependencies change, or setup steps are modified.

## Useful References
- Hono Docs: https://hono.dev
- jose (JWT): https://github.com/panva/jose
- postgres.js: https://github.com/porsager/postgres
- Cloud Run Docs: https://cloud.google.com/run/docs
- Vitest Docs: https://vitest.dev
- tsup Docs: https://tsup.egoist.dev

---

_This document is living guidance. Update it as the project evolves and new conventions land._
