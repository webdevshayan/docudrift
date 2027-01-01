# Case study: our first production scan opened a real PR — against our own repo

Our first production scan ran against `webdevshayan/gork` — an app in our own GitHub account — and ended with a real pull request: [gork#56](https://github.com/webdevshayan/gork/pull/56), 8 documentation files changed. Here's what it found, what it got wrong, and what we fixed because of it.

## The product

DocuDrift scans your README and docs against the actual code, finds drift, and opens PRs that fix it. Two structured lists — code symbols (routes, env reads, tables, CLI flags) and doc claims — are diffed; fixes above your threshold land as labeled PRs on a `docudrift/*` branch. DocuDrift never auto-merges.

## Extraction: lists, not files

Extractors are AST-lite — regex plus structural heuristics, no tree-sitter. Caps bound everything: ≤50 MB tarball, ≤2000 files, ≤3000 symbols, ≤2000 claims, ≤60 KB LLM payload, 90 s scan deadline. Raw file contents never leave the worker or reach the LLM — the diff sees names, paths, line numbers only.

## The deterministic 6-rule backbone

Six exact-match rules run on every scan at zero cost: env documented but never read, endpoint without a route, endpoint with the wrong verb, symbol missing, CLI flag missing, npm script missing — each at 0.8–0.9 confidence. The LLM pass only *extends* this with judgment calls; on parse failure or timeout the deterministic result stands alone. The LLM can add drifts — it never gates them.

## The gork scan: what worked, what didn't

It first sat `queued` forever — nothing drained it. Fixed: in-request drain, a 2-minute heartbeat, a stale-scan reaper. At scan time the LLM pass was also silently disabled by an env-name mismatch (`OPENROUTER_API_KEY` set, probe reading `LLM_API_KEY`), so the deterministic pass carried it: roughly 360 drifts fixed; PR #56's body counts 206 across 8 doc files.

The honest problem: precision. The bare-caps env matcher read prose words like `APK` and `VPS` as environment references — "[Download the APK]" landed in the PR at 0.90 confidence. v0 answer: confidence threshold (default 0.7) plus one-click dismissal; extraction-quality work is tracked as issue #34. The key mismatch is fixed and `/api/health` now reports `llm:"configured"`.

## Adversarial pass: three real findings

An adversarial pass ran ~30 attack scenarios and found three exploitable issues, all fixed with tests: the webhook push path peeked the scan quota without consuming it — now `consumeRate`; a concurrent-drain race let two workers run one repo — now an atomic `claimScanForRun`; and proposed fixes were secret-stripped but not sanitized before being committed into doc files — now `sanitizeFixForDocs`. A fourth fix binds accounts to the (email, GitHub login) pair at sign-in.

## Measured performance

Local vitest with mocked GitHub + LLM (docs/perf-seo-review.md):

| Scenario | Measured | Budget |
|---|---|---|
| Full scan pipeline (fixture repo) | ~30–700 ms per scan | 90 s |
| Drain pulse (heartbeat) | ~346 ms per pulse | 45 s / ≤2 scans |
| /api/health | < 1 ms | curl window |

181 tests (180 passing plus one gated live check).

## Try it

Live at https://docudrift.vercel.app — private beta, fine-grained-PAT sign-in. GitHub App mode is designed and the webhook endpoint ships now; registration is a pending manual step.
