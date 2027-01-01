# Security review — adversarial consolidation round

Date: 2027-01-01 · Head reviewed: 7e94133 → hardening commits on main · Scope: webhook, PAT handling, IDOR, PR engine, secret stripping, rate limits, headers/session. Method: local server + file: DB + mocked GitHub/LLM; each scenario below was verified by test execution (test names cited) or code reading where marked. Guardrail honored: no real scans, no PRs opened by testing; the single live check was the gated OpenRouter validation (one call, fixture repo).

## Verdict summary

| Area | Verdict |
|---|---|
| 1. Webhook HMAC/allowlist/replay | PASS (fixed: quota now consumed; burst brake implemented) |
| 2. PAT handling | PASS (fixed: identity binding on signin + rotation) |
| 3. IDOR | PASS |
| 4. PR engine abuse | PASS (fixed: proposed fixes sanitized for doc commit) |
| 5. Secret stripping | PASS |
| 6. Rate limits | PASS (fixed: webhook push quota + 60/min brake) |
| 7. Headers/session | PASS |
| 0. Health probe / LLM key agreement | FIXED |

## 0. /api/health `llm:"missing"` vs configured LLM (known issue — FIXED inline)

- Root cause: `isLlmConfigured()` read the raw `env.LLM_API_KEY` only, while the LLM client composes `LLM_API_KEY ?? OPENROUTER_API_KEY` (the production project sets the latter). Probe and client disagreed.
- Fix: `src/lib/config/env.ts` — `isLlmConfigured()` checks both names; the probe and the client now read the same composition. Empty-string `OPENROUTER_API_KEY` still counts as unset (CI compatibility).
- Verified: `test/unit/llm-health.test.ts` (OPENROUTER_API_KEY-only env ⇒ `isLlmConfigured()===true`, `GET /api/health` returns `llm:"configured"`); live verification: one gated OpenRouter call with the real key succeeded (`test/live/llm-validation.test.ts`, 7 drifts, 3.1s). Production confirmed reporting `llm:"missing"` before this fix deploys; re-check after deploy.
- Docs: README env table + `.env.example` now document the alias (`LLM_API_KEY` primary, `OPENROUTER_API_KEY` fallback).

## 1. Webhook `/api/github/webhook`

| Attack | Verdict | Evidence |
|---|---|---|
| HMAC tampering (body ≠ signature) | PASS | `test/unit/webhook.test.ts` "rejects a tampered body" |
| Wrong secret | PASS | same file, "rejects a wrong-secret signature" |
| Replay of an 11-min-old push | PASS | replay window derives from the HMAC-signed payload timestamp (`head_commit.timestamp`/`pushed_at`), so a replayed capture is rejected (`REPLAY_WINDOW_MS` = 10 min). `installation` events carry no timestamp and are accepted as idempotent upserts (documented residual, see issue). |
| Event allowlist bypass | PASS | allowlist `push`/`installation` only; other events 400. Route dispatch keys off the verified event, not payload contents. |
| Missing/malformed headers | PASS | missing signature ⇒ 401; non-sha256 scheme or non-hex ⇒ 401; `WEBHOOK_SECRET` unset ⇒ 503 (no unsigned traffic processed). |
| Timing-safe compare | PASS | `verifyHmacSignature` uses regex-validated hex + length pre-check + `crypto.timingSafeEqual`; bearer endpoints (`/api/scan/run`, `/api/cron/tick`) use constant-time XOR loops with length pre-check. |
| Scan-quota bypass via pushes | **FIXED** | Push path used `peekRate` (never increments) — unlimited pushes could enqueue unlimited scans. Now `consumeRate` (`test/integration/webhook-quota.test.ts`: 10 enqueues, 11th ⇒ 202 `rate_limited`, no row). |
| Burst brake (60/min/IP) | **FIXED** | Documented in docs/security.md §6 but unimplemented. Implemented as `wh:{ip}` `consumeRate` applied AFTER HMAC verification (unsigned floods cannot fill GitHub's real-IP bucket). Test: 61 verified deliveries ⇒ 429. |

## 2. PAT handling

- Encryption at rest: AES-256-GCM, scrypt-derived key, `v1.iv.tag.ct` envelope — `test/unit/session.test.ts` (round-trip, tamper ⇒ decrypt null).
- Decrypt failures: `decryptToken` returns null on any failure; scan aborts with "no github credential" (scan row → failed); signin/rotate re-validate the token with GitHub first.
- PAT never in logs/PR bodies/errors: static test asserts zero `console.*` in src (test/unit/hardening.test.ts); runtime test builds a PR body from drifts containing classic + fine-grained PAT shapes and asserts neither appears (both → `[REDACTED]`); GitHub/LLM error messages contain only status codes and truncated messages; tokens are never placed in URLs (Authorization header only).
- Cross-account rotation: `rotatePat` writes only the session's own account row. **FIXED (identity binding)**: `signin`/`rotatePat` now enforce the (email ↔ GitHub-login) pair via `src/lib/security/identity.ts` — previously, signin with ANY valid PAT under a victim's email would rebind and inherit the victim's account (repos, stored PAT, scan/PR capability). Now: email conflict with a different GitHub login ⇒ `email_taken`; rotating to a different login's PAT ⇒ `token_identity_mismatch`. Tests: `test/unit/hardening.test.ts` (decision) + inline action wiring.
- Residual (issue filed): email is still unverified — binding is a stopgap; proper fix is email verification or OAuth-based identity.

## 3. IDOR

- Every server action (`addRepo`, `startScan`, `dismissDrift`, `setThreshold`, `rotatePat`) re-derives `accountId` from the signed session, never a parameter; repo/scan/drift fetches are owner-scoped or join-scoped (`getRepoForOwner`, `getScanForOwner`, `getDriftForOwner`) — foreign ids behave as 404/`not_found`, never 403.
- Machine paths (`/api/scan/run` scanId/repoId modes) are CRON_SECRET-gated; webhook paths scope by repo resolved from the HMAC-signed payload.
- Tests: `test/integration/ownership.test.ts` (two accounts, cross-access on repos/scans/drifts/dismiss/threshold), `test/integration/routes.test.ts`.
- Enumerable scan ids: ULIDs are unguessable AND the fetches are owner-joined, so guessing buys nothing. PASS.

## 4. PR engine abuse

| Attack | Verdict | Evidence |
|---|---|---|
| `doc_path` traversal (../, absolute, %2e%2e, backslash, null byte, home-relative) | PASS | `test/unit/pr-sanitize-path.test.ts` full matrix; reject-before-any-write in `runPrEngine` |
| .md-only enforcement | PASS | `.md`/`.mdx` only; `src/index.ts`, `.env`, html rejected |
| Markdown/HTML in PR bodies (script/img callbacks, js/data URIs) | PASS | `test/unit/pr-body.test.ts`; `sanitizeMarkdown` strips tags+bodies, on* handlers, schemes, mentions, caps 4000 |
| **Proposed fixes committed into doc files** | **FIXED** | `proposed_fix` was secret-stripped but NOT HTML-sanitized before `applyLineFix` committed it into user files — an LLM echo could plant `<script>`/handler payloads in docs. New `sanitizeFixForDocs` (HTML strip, on* handlers, schemes, secret battery, no @mention mangling for file content) applied at drift persistence (`test/unit/hardening.test.ts`). |
| Branch-name injection via scan ids | PASS | branch names are built from DB-generated ULID scan ids; `createBranchRef` refs validated by the pinned client (`assertOwnerRepo` + namespace check) |
| Quota bypass (6th PR on free) | PASS | `pr:{repoId}` `consumeRate`, 30d window, blocked ⇒ drifts stay open; paid unlimited. `test/unit/ratelimit.test.ts` + `test/unit/pr-engine.test.ts` quota gate |
| Concurrent scans on the same repo | **FIXED** | `startScan`/drain had a check-then-act race (two drainers both ran the same repo). New atomic `claimScanForRun` (single UPDATE ... WHERE queued AND no other running scan of the repo RETURNING id); losers exit without touching the winner's row (`test/unit/scan-claim.test.ts`). |
| Same scan opening two PRs | PASS | head-branch dedup + open-PR signature dedup + 422 tolerance (`test/unit/pr-engine.test.ts`) |

## 5. Secret stripping

- Battery (generic kv, AWS, GitHub, sk-, Slack, Stripe, Google, Telegram, JWT, private keys, libsql URLs) applied to: LLM payload views (`buildPayload`), stored drift fields + proposed fixes (scan runner), deterministic + LLM drifts (`runDiff`), PR bodies/evidence (`buildPrBody` → `sanitizeMarkdown` → battery), model echo (`sanitizeLlmDrift`).
- Entirely-secret claims are dropped (`isOnlySecret`). Raw file contents never leave the worker — payload is structured lists only.
- Tests: `test/unit/secrets.test.ts` (15 cases) + runtime PR-body leak test (hardening round). PASS.

## 6. Rate limits

- 11th scan/day blocked with reset time: `consumeRate` atomic upsert, `resetAt` surfaced in the action message (`test/unit/ratelimit.test.ts`). PASS.
- Webhook 60/min: implemented this round (post-verification, per-IP). PASS.
- Concurrent dispatch races: fixed via atomic claim (see §4). Heartbeat drain caps 2 scans/45s budget.

## 7. Headers/session

- Cookie: `httpOnly`, `secure`, `sameSite=lax`, path=/, 7-day maxAge (set at signin). PASS. (Note: `secure:true` also on local http dev — browsers will drop it over plain http; dev-only friction, not a security issue.)
- CSP/XFO/nosniff/HSTS/Referrer-Policy/Permissions-Policy: applied to all routes via `next.config.ts` headers. PASS. Residual (issue filed): CSP `script-src` still allows `'unsafe-inline'` (Next hydration without nonce middleware) — hardening backlog.
- Auth bypass on /dashboard: all three pages `redirect("/signin")` without a session; `test/integration/routes.test.ts` + ownership suites cover the data layer. Session tampering: HMAC-SHA256 over the payload, timing-safe verify, exp enforced (`test/unit/session.test.ts`). PASS.

## Issues filed (non-inline)

- #36 security: email remains an unverified identity — replace the (email, login) binding stopgap with email verification or OAuth (label: security)
- #37 security/hardening: CSP `script-src 'unsafe-inline'` — adopt nonce-based CSP via middleware (label: security)
- #38 security (residual, accepted for beta): `installation` webhook events have no replay window (no timestamp in payload); GitHub delivery GUID is not tracked for idempotency (label: security)

All inline fixes are covered by tests added in the same commits.
