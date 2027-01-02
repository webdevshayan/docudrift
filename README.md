# docudrift

DocuDrift — finds documentation drift and opens PRs that fix it.

Docs rot. Code moves, READMEs don't. DocuDrift scans a repository's documentation (README.md, docs/**/*.md) against the actual code, finds the places where docs claim things the code no longer does — env vars that are never read, endpoints that don't exist, symbols that were renamed, CLI flags that vanished, and opens PRs with the fixes. High-confidence only (≥0.7 by default), never auto-merged, full drift history per repo in a dashboard.

## How it works

1. **Install** — sign in with your email and a GitHub PAT (fine-grained, contents + pull requests). Private beta.
2. **Scan** — we pull the repo tarball and run AST-lite extractors: code symbols (functions, routes, env reads, tables, CLI flags) and doc claims (what your docs say the code does). Raw file contents never leave the worker and never reach the LLM.
3. **Diff** — a structured LLM pass (symbol list + claim list, capped) plus a deterministic exact-match pass produce drifts with confidence scores.
4. **PRs** — fixes above your threshold are committed to a `docudrift/fix-drift-<scan-id>` branch and opened as labeled PRs. You review and merge; DocuDrift never merges.
5. **Dashboard** — per-repo scan history, drifts with confidence + evidence, approve/dismiss tracking, per-repo threshold.

## Quickstart (local dev)

```bash
git clone https://github.com/webdevshayan/docudrift.git
cd docudrift
npm install
cp .env.example .env        # fill in values, or leave DATABASE_URL as the file: fallback
npm run dev                 # http://localhost:3000
```

Local dev uses `DATABASE_URL=file:./data/docudrift.db` (libSQL) — no Turso account needed.

## Environment variables

| Var | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Turso `libsql://…` in prod; `file:./data/docudrift.db` for local/CI |
| `DATABASE_AUTH_TOKEN` | prod only | Turso auth token (not needed for `file:`) |
| `LLM_BASE_URL` | no | OpenAI-compatible endpoint; defaults to OpenRouter `https://openrouter.ai/api/v1` |
| `LLM_API_KEY` | one of these two | Key for the LLM endpoint. Primary name; **`OPENROUTER_API_KEY` is accepted as a fallback alias** — the app uses `LLM_API_KEY` if set, else `OPENROUTER_API_KEY`, and `/api/health` reports `llm:"configured"` when either is present. Deployments may name the key either way. |
| `OPENROUTER_API_KEY` | one of these two | Alias of `LLM_API_KEY` (production convention). Empty string counts as unset. |
| `LLM_DIFF_MODEL` | no | Defaults to `meta-llama/llama-3.3-70b-instruct` |
| `SESSION_SECRET` | yes | HMAC key for session cookies + PAT encryption at rest (32+ bytes) |
| `CRON_SECRET` | yes | Bearer token for `/api/scan/run` and `/api/cron/tick` |
| `WEBHOOK_SECRET` | optional | GitHub webhook HMAC secret — unset ⇒ webhook endpoint returns 503 |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | future | Only when GitHub App mode goes live |

The LLM key alias exists because the production project was provisioned with `OPENROUTER_API_KEY`; `src/lib/config/env.ts` composes `LLM_API_KEY ?? OPENROUTER_API_KEY` once, and both the LLM client and the health probe read that same composition (`isLlmConfigured` checks both names).

Never commit real values — `.gitignore` blocks `.env*`, `data/`, `.secrets/`, keys.

## Plans

- Free: 10 scans/day/repo, 5 doc-fix PRs/repo/month, threshold ≥0.7.
- Paid ($15/repo/mo): unlimited PRs, 100 scans/day.

## Documentation

- [Architecture](docs/architecture.md) — stack, module map, pipeline, GitHub modes
- [Extraction](docs/extraction.md) — symbol + claim extractors, caps
- [Diff logic](docs/diff-logic.md) — LLM diff, validation, deterministic fallback
- [PR engine](docs/pr-engine.md) — branching, commits, dedup, plan enforcement
- [Security](docs/security.md) — webhooks, tokens, sanitization, rate limits, IDOR
- [Data model](docs/data-model.md) — tables, indexes
- [API & pages](docs/api.md) — routes, server actions, error envelope
- [Release plan](docs/release-plan.md) — v0.1.0 → v0.6.0 with acceptance criteria

## Behind the code

This project is built AI-assisted, and the git history shows it: some commits were written by coding agents working from a task plan, and the issue tracker mixes agent-opened plan items with human review findings. What stays human: the direction, the tradeoffs, and the sign-off on what ships.

## License

MIT — see [LICENSE](LICENSE).
