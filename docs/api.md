# API & Pages

RSC pages by default (docs/architecture.md §4); server actions for UI mutations; API routes only for machine callers.

## 1. Pages

### `/` — Landing
Static RSC. Pitch + one CTA to `/signin`. No session check.

### `/signin`
RSC with a client form component (the only client code needed: form state). Posts a server action `signin(email, ghPat)` → creates/updates account row, encrypts PAT, sets session cookie, redirects `/dashboard`. Also accepts a GitHub fine-grained PAT with scope guidance text (docs/security.md §2).

### `/dashboard`
RSC. Repos list (name, owner, plan, last scan status/time, open drift count) + "Add repo" form (server action `addRepo`). Each repo links to its detail page.

### `/dashboard/repos/{id}`
RSC. Scan history (status, started/finished, symbol/claim/drift counts) + selected scan's drifts table: claim, doc location, category, confidence, code reality, PR link, status. Actions per drift: **Dismiss** (server action `dismissDrift`) / view proposed fix inline. Threshold control (server action `setThreshold`). 404 (not 403) for foreign ids (docs/security.md §7).

### `/dashboard/settings`
RSC. Account info, token rotation (re-enter PAT), plan display, quota usage (scans today, PRs this month).

## 2. Server actions

All in `actions/`, zod-validated input, session-authenticated, owner-scoped, `revalidatePath` on success.

| action | input | behavior | errors |
|---|---|---|---|
| `addRepo` | `{ ghOwner, ghName }` | resolve default branch via API, insert `repos` + `configs` (UNIQUE(owner,gh_owner,gh_name) — conflict ⇒ friendly error), initial scan enqueued | `repo_not_found`, `duplicate`, `token_insufficient` (404/403 from GitHub on the check call) |
| `startScan` | `{ repoId }` | ownership check; no `running` scan already; rate limit 10/day free; insert scan `queued`; `void runScan(id)` | `not_found`, `scan_in_flight`, `rate_limited` (with reset time) |
| `dismissDrift` | `{ driftId }` | ownership via scan→repo join; set `status='dismissed'` | `not_found` |
| `setThreshold` | `{ repoId, threshold }` | 0.3–0.95 range clamp; update `configs.threshold`; no retroactive re-filtering of past drifts | `not_found`, `invalid_threshold` |

Return shape from actions: `{ ok: true, ...data }` or `{ ok: false, error: ErrorCode, message }` — same envelope as API (§4).

## 3. API routes (machine callers)

### `GET /api/health`
No auth. `{ ok: true, db: true, llm: 'configured'|'missing', version }` — pings DB with `SELECT 1`. 200 even when LLM unconfigured (degrades, doesn't die); 503 when DB unreachable.

### `POST /api/scan/run`
Auth: `Authorization: Bearer ${CRON_SECRET}` (constant-time compare). Two modes:
- `{ "scanId": "..." }` — execute a queued scan (cron safety-net picking up queued rows).
- `{ "repoId": "..." }` — start a scan for a repo (manual trigger from ops), subject to the same rate limit + in-flight guard.
Response: `{ ok: true, scanId, status, symbolsCount, claimsCount, driftsCount, prsOpened, stats }`. Runs the full pipeline within the 90s budget; timeout ⇒ scan marked failed, 500 with scanId so cron can retry.

### `POST /api/github/webhook`
Auth: `X-Hub-Signature-256` HMAC-SHA256 timing-safe verification, gated by `WEBHOOK_SECRET` presence (503 when unset — docs/security.md §1). Events:
- `push` → repo lookup by `installation` payload (App mode) → enqueue scan (rate-limited; silently no-op on limit with 202).
- `installation` → created: upsert repos + configs(install_id); deleted: set repos `status='disabled'`.
Always 200/202 (GitHub retries on 5xx; we enqueue and return immediately — webhook handler does no heavy work).

### `POST /api/cron/tick`
Auth: `Bearer CRON_SECRET`. Sweeper + scheduler: reap scans `running` >5min → `failed`; find repos due for scan (never scanned, or last scan > interval); enqueue. Response: `{ ok: true, reaped: n, enqueued: m }`. Wired to vercel.json cron schedule.

## 4. Error envelope

Every non-2xx response (API routes and server-action failures surfaced to client):

```jsonc
{
  "ok": false,
  "error": "rate_limited",        // machine-readable snake_case
  "message": "Scan limit reached (10/day on free plan). Resets at 2027-01-02T00:00:00Z.",
  "requestId": "req_ULID"         // logged server-side for correlation
}
```

Error codes (closed set): `unauthorized`, `forbidden`, `not_found`, `invalid_input`, `rate_limited`, `scan_in_flight`, `repo_not_found`, `duplicate`, `token_insufficient`, `webhook_not_configured`, `internal`. `internal` never leaks stack traces or env values (docs/security.md §8). Success responses carry `"ok": true`.
