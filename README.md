# docudrift

DocuDrift — finds documentation drift and opens PRs that fix it.

Docs rot. Code moves, READMEs don't. DocuDrift scans a repository's documentation (README.md, docs/**/*.md) against the actual code, finds the places where docs claim things the code no longer does — env vars that are never read, endpoints that don't exist, symbols that were renamed, CLI flags that vanished — and opens PRs with the fixes. High-confidence only (≥0.7 by default), never auto-merged, full drift history per repo in a dashboard.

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
| `LLM_BASE_URL` | yes | OpenAI-compatible endpoint (OpenRouter: `https://openrouter.ai/api/v1`) |
| `LLM_API_KEY` | yes | Key for the LLM endpoint |
| `LLM_DIFF_MODEL` | no | Defaults to `meta-llama/llama-3.3-70b-instruct` |
| `SESSION_SECRET` | yes | HMAC key for session cookies + PAT encryption at rest (32+ bytes) |
| `CRON_SECRET` | yes | Bearer token for `/api/scan/run` and `/api/cron/tick` |
| `WEBHOOK_SECRET` | optional | GitHub webhook HMAC secret — unset ⇒ webhook endpoint returns 503 |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | future | Only when GitHub App mode goes live |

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

## License

MIT — see [LICENSE](LICENSE).
