# Performance & SEO review

Date: 2027-01-01 · Head: hardening round on main · Method: local vitest with mocked GitHub (in-memory tarball) + mocked LLM; production verified read-only via `/api/health` and `/`.

## Performance

Budgets (docs/architecture.md §5.2): scan 90s hard deadline; synchronous drain 55s (function cap 60s); heartbeat drain pulse 45s / ≤2 scans; LLM 30s timeout; GitHub calls 10s (REST) / 30s (tarball); PR phase deadline-stop before every write.

| Scenario | Measured (local, mocked GitHub+LLM) | Budget | Verdict |
|---|---|---|---|
| Full scan pipeline (tarball → extract → deterministic+LLM diff → PR phase, fixture repo) | ~30–700 ms per scan (perf guard logs `[perf] full mocked scan wall-time`; full-suite e2e ≈ 300–700 ms) | 90,000 ms | PASS |
| Deadline behavior | LLM pass skipped when remaining budget < 35s (`stats.llmSkippedForDeadline`), partial state persisted, scan always reaches terminal status | — | PASS (drain.test.ts: deadline-hit partial persistence) |
| Drain pulse (heartbeat) | Budget math enforced in `drainQueuedScans` (45s / max 2, MIN_SLICE 10s); stale running scans reaped first | ≤ 50s answer | PASS (`test/unit/drain.test.ts`, 346 ms per pulse in tests) |
| /api/health | < 1 ms locally (memoized `ensureDb` + single `SELECT 1`) | curl window | PASS (perf guard logs `[perf] /api/health`) |
| Tarball caps | 50 MB download cap (streamed, content-length pre-check), 200 MB decompression bomb ceiling via `zlib maxOutputLength`, 2000-file / 500 KB-per-file / binary skips | — | PASS (`test/unit/tarball-caps.test.ts` incl. a real bomb fixture) |
| PR batch deadline-stop | Gate before ANY write (branch creation) + per-file gate + per-PUT gate; drifts left open on budget hit | — | PASS (`test/unit/pr-engine.test.ts` deadline test) |
| Extraction caps | 3000 symbols / 2000 claims collectors, deadline check between files and between doc lines; loops are bounded by caps or by tar byte length (`parseTar` while loop bounded by `tarBytes.byteLength`; pax/GNU-longname headers consume their data). No unbounded loops found. | — | PASS |
| LLM payload | 60 KB cap with staged truncation (behavior → symbol claims → symbol tail, binary-search fit); secret-stripped views | — | PASS (`test/unit/diff-runner.test.ts`) |
| Dashboard render | `listReposForOwner` is N+1 (per repo: last scan + drifts join). Fine at MVP scale; filed as backlog (issue #39). No unbounded query: owner-scoped, scans limited to 25. | — | PASS w/ backlog note |

Wall-clock note: local numbers are in-memory mocks; production adds network. The deadline-aware design (every phase gated by `now() >= deadline`) is the actual guarantee under real latency; the mocked numbers prove the offline path cannot loop unboundedly.

## SEO

Public surface = landing page + robots.txt + sitemap.xml only. Everything else is auth-gated (`/dashboard*` redirects to `/signin` without a session) and now also sends `noindex`.

| Item | State | Verdict |
|---|---|---|
| Landing metadata | Title, description, canonical (`https://docudrift.vercel.app/`), OpenGraph (type/url/siteName/title/description), Twitter card `summary` — `src/app/page.tsx` | ADDED |
| metadataBase | `src/lib/site.ts` SITE_URL, wired into `layout.tsx` so relative OG/canonical resolve | ADDED |
| robots.txt | `/api/`, `/dashboard`, `/dashboard/`, `/signin` disallowed; sitemap pointer — `src/app/robots.ts` (emitted statically at build) | ADDED |
| sitemap.xml | Landing only — `src/app/sitemap.ts` (emitted statically at build) | ADDED |
| noindex on gated pages | `/signin`, `/dashboard`, `/dashboard/repos/[id]`, `/dashboard/settings` export `robots: { index:false, follow:false }` | ADDED |
| Semantic headings | Landing: single `h1`, one `ul`, CTA link; dashboard pages `h1`/`h2` hierarchy | PASS (existing) |
| JSON-LD | Optional — not added (single-page product landing; no rich-result benefit) | SKIPPED by design |
| Tests | `test/unit/seo.test.ts`: landing metadata presence (title/description/canonical/og/twitter), robots rules + sitemap pointer, sitemap contains exactly the landing | ADDED |

Build output confirms `○ /robots.txt` and `○ /sitemap.xml` static routes.

## Quality gate (hardening round)

- `tsc --noEmit` clean; `eslint .` clean; `next build` succeeds from clean `.next`.
- Test suite: 181 collected, 180 passed + 1 gated live skip, run 3× consecutively with zero flakes.
- Env documentation: README env table ↔ `.env.example` ↔ `src/lib/config/env.ts` — now includes the `OPENROUTER_API_KEY`/`LLM_API_KEY` alias composition story (`LLM_API_KEY` primary, `OPENROUTER_API_KEY` fallback, empty = unset); `LLM_BASE_URL` marked optional (defaults to OpenRouter).
- No TODO debt introduced in this round (all fixes carry tests + docs references).
