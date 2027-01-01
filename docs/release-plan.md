# Release Plan

Six milestones, each shippable and independently testable. Version tags on merge to `main`.

## v0.1.0 — Scaffold + CI

**Scope**: Next.js 15 App Router + TS strict + Tailwind + Drizzle/libsql wired; pages `/`, `/signin`, `/dashboard` as stubs; `/api/health` live; `.github/workflows/deploy.yml` (push main → vercel build/deploy, proven beacon/vibecheck pattern); `.env.example`, `.gitignore`, LICENSE (MIT, webdevshayan); schema files per docs/data-model.md; migrations applied to Turso in CI.

**Acceptance**:
- `npm run build` passes with `strict: true`.
- Push to main deploys green to Vercel (`docudrift` project); `/api/health` returns `{ok:true, db:true}` against Turso.
- `DATABASE_URL=file:./data/docudrift.db` works locally with the same schema.
- CI runs `tsc --noEmit` + build; deploy job gated on them.

## v0.2.0 — Extraction engine + tests

**Scope**: tarball fetch (≤50MB, SSRF-pinned client, skips per docs/extraction.md §2.1); code-symbol extractor JS/TS (functions/classes/exports/env reads/Next routes/drizzle tables), Python (def/class/os.environ/FastAPI+Flask routes), generic (argparse/commander/yargs/click flags, package.json scripts); claim extractor (backticks, env mentions, endpoints, CLI, behavior sentences, fences); caps enforcement (3000 symbols / 2000 claims / 90s deadline-aware).

**Acceptance**:
- Unit tests: fixture repos (one TS, one Python) produce exact expected symbol sets per extractor rule.
- Claim extractor test: fixture README yields correct `(kind, doc_path, doc_line)` tuples.
- Caps: a synthetic oversized repo truncates with `truncatedSymbols`/`truncatedClaims` flags set, scan still completes.
- Scan of this very repo (docudrift) end-to-end to `scans.symbols_count/claims_count` persisted.
- No raw file content ever persisted in scan artifacts (assert in tests).

## v0.3.0 — LLM diff + drifts

**Scope**: prompt builder (structured lists only, versioned); OpenRouter client (`LLM_BASE_URL`/`LLM_API_KEY`/`LLM_DIFF_MODEL`, default `meta-llama/llama-3.3-70b-instruct`); strict JSON parse + zod validation + per-item drop; deterministic fallback pass (docs/diff-logic.md §5 table); merge logic; drift persistence; threshold handling.

**Acceptance**:
- Golden test: fixture (symbols, claims) → recorded LLM response (cassette/mock) → expected drift set; parse-failure case yields deterministic-only result with `llmParseFailed=true`.
- Deterministic rules: all six table rows covered by tests including negative matches.
- No LLM call contains raw file bodies (assert on request payload in tests).
- Live sanity: one real scan against a known-drifted fixture repo produces ≥1 env drift ≥0.9 and its proposed_fix is line-replaceable markdown.

## v0.4.0 — PR engine

**Scope**: branch `docudrift/fix-drift-<scan-id>` creation; Contents API commit path (batch, sha-retry, stale-drop); PR open with evidence body; label `docudrift` auto-create; dedup rules (per-scan, open-PR check, one-live-PR-per-repo); plan hook `assertPrQuota` (5 PRs/repo/mo free, paid unlimited); drift status transitions to `pr_created`.

**Acceptance**:
- Fixture repo test (GitHub API mocked): branch created, one commit per touched file, PR body lists every drift with confidence + evidence, PR labeled.
- Dedup: second run same scan id is a no-op; existing open docudrift PR ⇒ skip with `skippedExistingPR`.
- Quota: 6th PR attempt in 30-day window blocked, drifts still recorded.
- **No merge call exists in the codebase** (grep-able invariant asserted by a lint test).
- End-to-end (real GitHub, maintainer's test repo): PR appears in ≤5s after scan finish.

## v0.5.0 — Dashboard + history

**Scope**: real pages replacing stubs — `/dashboard` (repos + add repo), `/dashboard/repos/{id}` (scan history + drift table + dismiss + threshold), `/dashboard/settings`; server actions addRepo/startScan/dismissDrift/setThreshold; sessions (HMAC cookie, PAT encrypted at rest); cron tick wiring (`/api/cron/tick` + vercel.json).

**Acceptance**:
- IDOR tests: foreign repo/scan/drift ids 404 through every page and action.
- addRepo duplicate and token_insufficient flows render friendly errors.
- Dismiss flips status and persists across reload; threshold change reflected on next scan only.
- `/api/cron/tick` reaps stale scans and enqueues due repos (unit-tested with frozen clock).

## v0.6.0 — Security + rate limits + hardening

**Scope**: webhook endpoint live with HMAC-SHA256 timing-safe verify + event allowlist + replay window (503 until WEBHOOK_SECRET set); secret-stripping battery on all outbound surfaces; LLM-output sanitization (path traversal, markdown, HTML strip) upstream of PR engine; scan rate limits 10/day/repo free; SSRF-pinned client audit; secret-hygiene lint in CI (gitleaks-style regex test over fixtures).

**Acceptance**:
- Security tests: forged/replayed webhook signatures rejected; every sanitizer regex battery covered including `AKIA…`, `ghp_…`, `libsql://…?authToken=…`.
- Path traversal: `../`, absolute, `%2e%2e`, windows-style all rejected before any PR write.
- Rate limit: 11th scan in 24h window blocked with `rate_limited` + reset time.
- GitHub App registration checklist doc finalized (user action tracked in issues) — Mode B code paths behind the gate verified via mocked webhook with secret set.
- Full regression: milestones v0.2–v0.5 acceptance re-run green.

## Post-v0.6 (tracked in issues, not milestone-gated)

GitHub App installation flow UI, per-repo drift-timeline view, PR apply detection via PR state polling, paid-plan billing surface.
