# DocuDrift Architecture

DocuDrift scans a repository's documentation (README.md, docs/**/*.md) against its actual code, finds drift (docs claiming things the code no longer does), and opens PRs that fix the docs.

## 1. Product flow

```
install → scan job → symbol extraction → claim extraction → LLM diff → drifts → PRs → dashboard
```

1. **Install** — user signs in, adds a repo (PAT-based for private beta). Repo row is created scoped to their account.
2. **Scan** — a scan job fetches the repo tarball from GitHub, extracts code symbols and doc claims.
3. **LLM diff** — the structured symbol list + claim list (never raw file dumps) are diffed by an LLM into drift candidates.
4. **Drifts** — validated, thresholded (≥0.7 default), persisted.
5. **PRs** — high-confidence fixes are committed to a `docudrift/*` branch and opened as PRs. **Never auto-merged.**
6. **Dashboard** — per-repo drift history, approve/reject tracking, threshold settings.

## 2. Stack

| Layer | Choice | Notes |
|---|---|---|
| Framework | Next.js 15 (App Router) | React 19, RSC-first |
| Language | TypeScript `strict` | `strict: true`, `noUncheckedIndexedAccess`, `noImplicitOverride` |
| Styling | Tailwind CSS | utility-first, dark-capable |
| DB | Turso (libSQL) via Drizzle ORM + `@libsql/client` | Production: Turso. Local dev/CI: `DATABASE_URL=file:./data/docudrift.db` fallback. `drizzle-kit` for migrations |
| LLM | OpenRouter (OpenAI-compatible) | `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_DIFF_MODEL`; verified working model: `meta-llama/llama-3.3-70b-instruct` (cheap, good for structured diff). Any OpenAI-compatible endpoint works |
| GitHub | GitHub REST API via PAT (beta) | Contents API, PR API. GitHub App designed (below), registration is a user action |
| Deploy | Vercel + GitHub Actions | Actions build on push to `main` only: `npm ci → build → vercel pull → vercel build --prod → vercel deploy --prebuilt --prod` with `VERCEL_TOKEN` / `VERCEL_ORG_ID` / `VERCEL_PROJECT_ID` repo secrets |
| Auth | Session cookie + GitHub PAT | Minimal: PAT held server-side, encrypted at rest; session signed with `SESSION_SECRET` |

## 3. Module map

```
src/
  app/                        # Next.js App Router (RSC by default, see §4)
    page.tsx                  # landing /
    signin/page.tsx           # /signin
    dashboard/
      page.tsx                # repos list + add repo
      repos/[id]/page.tsx     # scan history + drifts per scan
      settings/page.tsx       # /dashboard/settings
    api/
      health/route.ts         # /api/health
      scan/run/route.ts       # /api/scan/run (cron + manual, CRON_SECRET bearer)
      github/webhook/route.ts # /api/github/webhook (App-ready)
      cron/tick/route.ts      # /api/cron/tick
  lib/
    db/
      schema.ts               # Drizzle tables (see docs/data-model.md)
      client.ts               # libsql client: DATABASE_URL (turso | file: fallback)
      repo.ts                 # typed data access, owner-scoped queries
    github/
      client.ts               # REST client, SSRF-pinned to api.github.com
      tarball.ts              # GET /repos/{o}/{r}/tarball → temp file (≤50MB)
      contents.ts             # GET/PUT /repos/{o}/{r}/contents/{path}
      prs.ts                  # create branch + PR, dedup, label docudrift
      webhook.ts              # HMAC-SHA256 signature verify (timing-safe)
    extract/
      symbols/                # code-symbol extractor (AST-lite)
        index.ts
        javascript.ts         # JS/TS regex+structure parser
        python.ts             # Python regex+structure parser
        generic.ts            # CLI flags, package.json scripts
      claims/                 # claim extractor
        index.ts              # md walk: README.md + docs/**/*.md
        matchers.ts           # backticks, env vars, endpoints, CLI, fences
      caps.ts                 # size/complexity caps enforcement
    diff/
      prompt.ts               # structured-input prompt builder
      parse.ts                # strict JSON parse + zod validation
      deterministic.ts        # fallback when LLM unavailable
      runner.ts               # orchestrates LLM diff + fallback merge
    pr/
      engine.ts               # branch, commit batch, open PR, dedup
      sanitize.ts             # markdown sanitize + path-traversal guard
    security/
      secrets.ts              # secret-pattern stripping (gitleaks-style)
      ratelimit.ts            # rate_limits table-backed limiter
      session.ts              # session sign/verify (SESSION_SECRET)
    config/env.ts             # env validation (server-only)
    cron/scheduler.ts         # which repos need a scan (10/day free default)
  actions/                    # server actions: addRepo, startScan, dismissDrift, setThreshold
  components/                 # client components only where interaction demands
```

## 4. RSC-by-default rules

1. Every file in `app/` is a **Server Component by default**. No `"use client"` unless the component needs: event handlers, `useState`/`useReducer`, browser APIs, or imperative lifecycle.
2. **No data fetching in client components.** Pages fetch via Drizzle in the RSC body directly (`await db.select()...`); pass plain serializable props down.
3. Mutations are **server actions** in `actions/` (never API routes for first-party UI calls). Each action: `zod`-validate input → owner-scoped DB query → `revalidatePath`. Server actions are authenticated by session cookie; every query filters by `owner_account_id` from the session (IDOR rule, see docs/security.md).
4. `"use server"` files export only async functions taking zod-parsed args — never raw DB handles.
5. API routes (`app/api/**`) exist only for machine callers: cron, webhook, health.
6. Loading/error states via `loading.tsx` / `error.tsx` per route segment; no client-side spinners for initial render.
7. No `NEXT_PUBLIC_*` secrets. All secrets read in server modules via `lib/config/env.ts` with zod validation and explicit failure at boot.

## 5. Scan pipeline design

### 5.1 Trigger

- Manual: server action `startScan(repoId)` → enqueue via DB row (`scans.status = 'queued'`) → a fire-and-forget `void runScan(scanId)` in the server action context, plus `/api/scan/run` (cron bearer) picks up queued scans as a safety net. Vercel serverless functions cap at 90s (Fluid) / 300s (Pro), so the 90s scan budget (§5.6) keeps scans inside one invocation.
- Cron: `/api/cron/tick` runs on a schedule (vercel.json cron), authorizes via `CRON_SECRET` bearer, finds repos due for a scan (rate-limited to 10/day free, configurable per plan), enqueues scans.
- Webhook (future, GitHub App): push event → verify HMAC → enqueue scan for that repo.

### 5.2 Phases (with time budget)

| Phase | Work | Budget |
|---|---|---|
| fetch | `GET /repos/{o}/{r}/tarball/{ref}` → temp file, check ≤50MB, decompress in-memory (or temp dir), cap file count | ≤15s |
| symbols | run extractors over source files (skip: `node_modules`, lockfiles, `dist`, `build`, `.next`, vendor, binary, >500KB single file) | ≤15s |
| claims | run claim extractor over README.md + docs/**/*.md (cap 2000 claims) | ≤10s |
| diff | build structured JSON (capped lists), call `LLM_DIFF_MODEL`, zod-validate output; merge with deterministic pass | ≤40s |
| persist | write drifts rows, update scan row | ≤5s |
| prs | PR engine for drifts ≥ threshold (≤5 PRs/repo/scan free) | ≤5s |

Hard deadline: at 90s wall-clock the scan persists whatever it has, marks `status='finished'` with `stats_json.partial=true`. Never leaves a scan stuck in `running` — a sweeper in `/api/cron/tick` reaps scans `running` for >5 minutes to `failed`.

### 5.3 Symbol extraction

AST-lite (regex + structural heuristics, no full parser dependency). Output rows:

```ts
{ symbol_type: 'function'|'class'|'export'|'env_read'|'route'|'db_table'|'cli_flag'|'script',
  name: string, path: string, line: number, signature_hint: string }
```

Details: docs/extraction.md. Caps: ≤3000 symbols per scan.

### 5.4 Claim extraction

Markdown walk over README.md + docs/**/*.md. Output rows:

```ts
{ claim: string, doc_path: string, doc_line: number,
  kind: 'env'|'endpoint'|'symbol'|'cli'|'behavior', confidence_hint: number }
```

Details: docs/extraction.md. Caps: ≤2000 claims per scan.

### 5.5 LLM diff

Inputs are **structured lists only** — symbol list + claim list as compact JSON. The prompt demands a strict JSON array of drifts `{doc_claim, code_reality, confidence, proposed_fix, category}`. zod-validated, threshold-filtered. Deterministic exact-match pass always runs and merges in (env documented-but-never-read, endpoint without route, symbol missing). Details: docs/diff-logic.md.

### 5.6 PR engine

Branch `docudrift/fix-drift-<scan-id>`; one commit per drift batch via GitHub Contents API (`PUT /repos/{o}/{r}/contents/{path}`); PR body lists each drift with confidence + evidence; label `docudrift`; dedup per scan; never auto-merge. Details: docs/pr-engine.md.

## 6. GitHub integration modes

### 6.1 Mode A — PAT (beta, live now)

- User pastes a classic PAT with `repo` scope during `/signin` or add-repo. Held server-side, encrypted at rest (`SESSION_SECRET`-derived key, AES-256-GCM), never returned to the client, never logged, never sent to the LLM.
- All GitHub calls use the user's PAT. Simplest path for private beta; scope discipline in docs/security.md asks users for fine-grained tokens (contents:read + pull_requests:write) once available.
- Rate limits: 5000 req/hr per token — fine for one-repo scans; scan budget plans against it.

### 6.2 Mode B — GitHub App (designed, registration is a user action)

The App route is designed and the webhook endpoint ships now (signature verification is implemented and gated by `WEBHOOK_SECRET` presence) — but **App registration is a manual user action** in the GitHub UI. The user must create:

1. **GitHub App** (Settings → Developer settings → GitHub Apps → New GitHub App):
   - **Homepage URL**: the deployed DocuDrift URL (e.g. `https://docudrift.vercel.app`).
   - **Webhook URL**: `https://<deployed-host>/api/github/webhook`.
   - **Webhook secret**: a 32+ byte random string — stored as the `WEBHOOK_SECRET` Vercel secret (a generated value already exists in the secrets dir as `docudrift_webhook_secret`; set with `vercel env add WEBHOOK_SECRET`).
2. **Permissions** (App settings → Permissions & events):
   - **Repository permissions**: `Contents` → **Read & write** (fetch tarballs, create branches, commit doc fixes); `Pull requests` → **Read & write** (open PRs); `Metadata` → **Read-only** (mandatory).
   - No other permissions. No `Administration`, no secrets access — the app reads source but never writes code beyond doc files.
3. **Subscribe to events**: `push` (rescan on doc/code changes), `installation` (track installs).
4. **Installation targets**: "Any account" for beta; install on the target repos.
5. After creation, the user copies the **App ID** and generates a **private key** — both set as Vercel secrets (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`) only when Mode B goes live. `configs.install_id` stores the per-repo installation id.

Mode B semantics:
- Webhook `push` → verify `X-Hub-Signature-256` (HMAC SHA-256, timing-safe) → look up repo by installation → enqueue scan.
- Installation/removed events flip `repos.plan`/status, delete tokens.
- App tokens (installation access tokens) replace PATs; token lifetime 1h, minted per scan.

### 6.3 Mode switching

`configs.install_id != null` ⇒ App mode for that repo; else PAT mode. The GitHub client factory checks the row first. No behavioral fork elsewhere in the codebase.

## 7. Deployment

- **Vercel project** `docudrift` (`prj_50b3KYOZ5vDK6x6zcJxmp1pl1d9D`), Turso DB `docudrift-shayanali.aws-ap-south-1.turso.io` already wired (`DATABASE_URL`, `DATABASE_AUTH_TOKEN` set on the project). Per-project secrets (`CRON_SECRET`, `WEBHOOK_SECRET`, `SESSION_SECRET`) generated in the secrets dir and set via `vercel env add`.
- **GitHub Actions** deploy workflow (`.github/workflows/deploy.yml`): trigger `push` to `main` only; `npm ci`, `npm run build`, `vercel pull`, `vercel build --prod`, `vercel deploy --prebuilt --prod` using repo secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`. Proven pattern from beacon/vibecheck.
- **Migrations**: `drizzle-kit push` applied in CI step before deploy (or a dedicated job) so schema is live before the new code; `DATABASE_URL`/`DATABASE_AUTH_TOKEN` from repo secrets in CI for the migration step.
- **Local dev**: `DATABASE_URL=file:./data/docudrift.db` fallback (libsql client handles both); `.env` copied from `.env.example`, never committed.
