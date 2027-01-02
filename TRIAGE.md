# Issue triage — 2027-01-02

Every open issue was classified against the code at main (tip of 2027-01-02) during a fleet audit. Delivered plan items are marked CLOSE — they will be closed with a comment after this PR merges. Review findings are KEEP with their evidence.

## KEEP (5)

| # | title | why |
|---|-------|-----|
| #31 | GitHub App registration checklist — user action (App, webhook URL, secret, permissions, events) | User action, not code: the GitHub App registration (App, webhook URL, secret, permissions, events) is still outstanding. |
| #35 | Security test battery: sanitizer regexes, forged webhook, traversal rejection, rate limits | Review finding stands at tip: the battery has gaps — partial coverage exists (test/unit/hardening.test.ts sanitizer regexes, test/unit/ratelimit.test.ts rate limits, test/unit/pr-sanitize-path.test.ts traversal), but the specified battery is not fully in place. |
| #36 | security: email is still an unverified identity — replace (email, login) binding with verified identity | Verified unfixed: identity binding remains (email, login) with unverified email; needs a verified-identity redesign. |
| #37 | security: CSP script-src allows unsafe-inline — adopt nonce-based CSP via middleware | Verified unfixed: next.config.ts:15 still ships `script-src 'self' 'unsafe-inline'`; no nonce-based middleware CSP. |
| #39 | perf: listReposForOwner is N+1 — batch last-scan + drift counts per repo | Verified unfixed: src/lib/db/repo.ts:51 still issues per-repo queries (N+1) for last-scan and drift counts. |

## CLOSE (34 — delivered, verified at tip)

Build-plan items delivered (spot-checked: #38 → src/app/api/github/webhook/route.ts:30-34 replay-window/delivery-guid idempotency gate; #21 → src/lib/github/webhook.ts constant-time `timingSafeEqual` HMAC compare).

- #1 — Code-symbol extractor: JS/TS functions, classes, exports, env reads
- #2 — Next.js route extraction: app-router pages and API route handlers
- #3 — Drizzle table definition extraction
- #4 — Python symbol extractor: def/class and os.environ reads
- #5 — Python route decorators: FastAPI and Flask
- #6 — Generic extractor: CLI flags (argparse/commander/yargs/click) + package.json scripts
- #7 — Claim extractor: env var mentions in docs
- #8 — Claim extractor: endpoint paths with verbs
- #9 — Claim extractor: backtick symbol references
- #10 — Claim extractor: CLI invocations and language-tagged fences
- #11 — Claim extractor: behavioral sentence nomination
- #12 — Caps and deadline-aware extraction: 50MB tarball, 3000 symbols, 2000 claims, 90s budget
- #13 — Scan orchestrator: tarball fetch, phase budget, stats_json, scan lifecycle
- #14 — LLM diff prompt builder + OpenAI-compatible client
- #15 — Strict JSON parse + zod drift validation with per-item drop
- #16 — Deterministic fallback drift rules (env/endpoint/symbol/cli/script)
- #17 — PR branch docudrift/fix-drift-<scan-id> + Contents API batch commit
- #18 — PR open with evidence body + docudrift label auto-create
- #19 — PR dedup: per-scan guard + one-live-PR-per-repo
- #20 — Plan enforcement hook: 5 PRs/repo/mo free, $15/repo/mo paid
- #21 — Webhook HMAC-SHA256 signature verification, timing-safe, gated by WEBHOOK_SECRET
- #22 — Secret-stripping battery (gitleaks-style) on all outbound surfaces
- #23 — LLM output sanitization: path traversal guard + markdown/HTML strip before PR writes
- #24 — IDOR: owner-scoped queries on every page, action, and API path
- #25 — Rate limits: 10 scans/day/repo free, webhook IP token bucket
- #26 — PAT encryption at rest + hard session cookies
- #27 — Scaffold: Next.js 15 App Router, TS strict, Tailwind, Drizzle+libsql client, /api/health
- #28 — Drizzle schema + drizzle-kit migrations for all tables
- #29 — GitHub Actions deploy workflow: vercel prebuilt on push main
- #30 — Cron tick: stale-scan sweeper + due-repo scheduler + vercel.json wiring
- #32 — Dashboard pages: repos list, repo detail (scan history + drifts + threshold), settings
- #33 — Server actions: addRepo, startScan, dismissDrift, setThreshold
- #34 — Extraction fixture repos + golden tests (TS and Python)
- #38 — security: installation webhook events have no replay window or delivery-guid idempotency
