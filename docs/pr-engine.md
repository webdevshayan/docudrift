# PR Engine

Turns threshold-passing drifts into doc-fix PRs. Target: **PR creation ≤ 5s per PR** (Contents API PUT + PR POST, two round trips; no local git).

## 1. Invariants

1. **NEVER auto-merge.** DocuDrift only opens PRs. No merge calls anywhere in the codebase; no merge buttons in the dashboard. Approve/reject in the dashboard means *keep or dismiss the drift record*, not merge the PR.
2. **Docs only.** The engine only writes to `*.md` paths under the repo (doc_path of a drift). Any proposed doc_path outside markdown or outside repo root is rejected (docs/security.md §5).
3. **User token.** All writes use the repo's credential (user PAT in beta, installation token in App mode). The token itself is never written into commits, PR bodies, or logs.

## 2. Branching

- Branch name: `docudrift/fix-drift-<scan-id>` (scan id is a ULID — safe in refs, sortable, unique per scan; brackets/hyphens fine after the leading `docudrift/`).
- Creation: `GET /repos/{o}/{r}/git/ref/heads/{default_branch}` → base sha; `POST /repos/{o}/{r}/git/refs` with `ref: refs/heads/docudrift/fix-drift-<scan-id>`.
- Branch already exists (re-scan collision): append `-r2`, `-r3` (`docudrift/fix-drift-<scan-id>-r2`); cap attempts at 3.
- Base branch is always the repo's default branch (not hard-coded `main`).

## 3. Committing fixes — Contents API

One commit per drift batch (not per drift — keeps the PR reviewable and stays inside the ≤5s budget):

- For each drift in the batch, `GET /repos/{o}/{r}/contents/{path}?ref=docudrift/fix-drift-<scan-id>` → current file sha + content (base64).
- Apply the proposed_fix: the fix is a markdown snippet referencing `(doc_path, doc_line)`; the engine replaces the offending claim at that line (env var line, endpoint line) or removes it when the fix says removal. Appends are appended at end-of-section. Simplest v0 behavior: **line-level replacement** of the claim line with the fix text; the fix text is generated to be line-replaceable by design.
- `PUT /repos/{o}/{r}/contents/{path}` with `{ message, content (base64), sha, branch }` — one PUT per touched file, all on the same branch; each PUT is its own commit (that's the "one commit per drift batch" granularity per file). Commit message: `docudrift: fix N documentation drifts (scan <scan-id>)`.
- Rate-guard: batch capped at 20 files; more ⇒ second PR from a follow-up scan.

## 4. Opening the PR

- `POST /repos/{o}/{r}/pulls` with `head: docudrift/fix-drift-<scan-id>`, `base: <default_branch>`.
- Title: `docudrift: fix documentation drift (scan <scan-id>)`.
- Body (markdown):

```markdown
DocuDrift found **N documentation drifts** in this scan. This PR applies the fixes.

| Drift | Doc | Category | Confidence |
|---|---|---|---|
| "Set WEBHOOK_SECRET in .env" | README.md:42 | env | 0.95 |
| "POST /api/v2/scan" | docs/api.md:8 | endpoint | 0.90 |

**Evidence**
- `WEBHOOK_SECRET` — documented in README.md:42, no `process.env.WEBHOOK_SECRET` read in the scanned code.
- `/api/v2/scan` — no route file matches; existing routes: /api/scan/run.

Each fix commits only doc changes. Review before merging — DocuDrift never auto-merges.
```

Evidence lines cite `(doc_path, doc_line, code_path, code_line)` from the drift row. PR bodies are sanitized markdown (no raw HTML — GitHub strips most, but we never emit it; no link schemes other than https).

- **Label** the PR `docudrift`. Create the label first if missing (`POST /repos/{o}/{r}/labels`, color `5319e7`, 404/422 tolerated).
- Persist back: drift rows get `pr_url`, `pr_number`, `status='pr_created'`; scan row gets `stats_json.prsOpened`.

## 5. Dedup

Per scan (primary guard): one branch, one PR per scan; the engine refuses to run twice for the same scan id (`scans.status` check + `pr_url` non-null check). Cross-scan guard (cheap, best-effort): before opening, `GET /repos/{o}/{r}/pulls?head={o}:docudrift/fix-drift-<scan-id>&state=open` — if one exists, update nothing, record its URL. Prior-scan guard: if an open `docudrift/*` PR exists whose title matches the same top drift signature (first claim), the new PR is skipped and drifts are recorded as `status='open'` with `stats_json.skippedExistingPR=true` — one live fix-PR per repo at a time.

## 6. Plan enforcement hook

- Free tier: **5 PRs per repo per month** (rolling 30-day window via `rate_limits` table, key `pr:{repo_id}`). Sixth PR attempt in-window is rejected; drifts stay recorded; dashboard shows the paywall state.
- Paid: **$15/repo/mo** — unlimited PRs (plan field on `repos`; enforcement hook `assertPrQuota(repoId)` in `lib/pr/engine.ts` is the single gate point so the billing surface can change without touching flow code).
- Scan rate limit (separate, docs/security.md §6): 10 scans/day/repo free.

## 7. Failure handling

- Contents GET 404 (doc file deleted since scan): drop that drift from the batch, note in `stats_json.staleDrifts`.
- PUT 409 (sha moved): re-GET, re-apply once; second conflict ⇒ drop drift.
- PR POST 422 (branch/PR exists): record existing PR, do not retry.
- Any failure mid-batch: drifts without a PR keep `status='open'` — never lost, dashboard shows them as not-yet-PR'd.
