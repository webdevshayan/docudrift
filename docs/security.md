# Security

DocuDrift reads private repos, sends structure to an LLM, and writes back into user repos. Every gate below is a shipping requirement, not an aspiration.

## 1. Webhook signature verification

`/api/github/webhook` verifies `X-Hub-Signature-256` on **every** request:

```ts
const sig = req.headers.get('x-hub-signature-256'); // "sha256=..."
const mac  = crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
const ok   = sig && crypto.timingSafeEqual(Buffer.from(sig.slice(7), 'hex'), Buffer.from(mac, 'hex'));
```

- **Timing-safe compare** (`crypto.timingSafeEqual`), never `===`.
- Raw body bytes are what's hashed — read the body as text once, pass the exact buffer.
- Constant-time hex compare or length-equal pre-check handled defensively (mismatched lengths ⇒ reject before `timingSafeEqual`, which throws on length mismatch).
- **Gated by presence**: if `WEBHOOK_SECRET` is unset, the endpoint returns 503 with `"webhook not configured"` — the route exists and the verification code is implemented now, ready for the day the user registers the GitHub App (a manual action; exact steps in docs/architecture.md §6.2). No unsigned webhook traffic is ever processed.
- Replay window: reject events older than 10 minutes (`X-GitHub-Delivery` timestamp check + `X-GitHub-Event` allowlist: `push`, `installation`).

## 2. Token scope discipline

- Ask users for **fine-grained PATs**: `Contents: Read & write` (tarball + doc commits), `Pull requests: Read & write`. Nothing else. No `Administration`, no `Secrets`, no `Workflows`. Classic `repo` scope is accepted in beta (it's what classic tokens grant) but the UI states the fine-grained recommendation.
- DocuDrift's own GitHub App permissions (when Mode B arrives): Contents read+write, Pull requests read+write, Metadata read — docs/architecture.md §6.2.
- Token storage: AES-256-GCM encrypted at rest, key derived from `SESSION_SECRET` (scrypt), stored in `configs` (or the user row). Decrypted only in server memory at call time. Never logged, never serialized to the client, never included in error messages, never sent to the LLM.
- `SESSION_SECRET`-signed session cookies (HMAC), `httpOnly`, `secure`, `sameSite=lax`, 7-day expiry.

## 3. SSRF: only api.github.com

- Every GitHub call goes through `lib/github/client.ts`, which pins `baseURL = 'https://api.github.com'` — the base URL is a module constant, not derived from any DB value or user input. Path segments are the only variable parts.
- Path parameters (`owner`, `repo`, `path`, `ref`, `branch`) are validated: `owner`/`repo` match `/^[A-Za-z0-9_.-]{1,100}$/`; content `path` must be a repo-relative markdown path after the traversal check (§5). No user-controlled scheme/host anywhere. `uploads.github.com` is not used (no media uploads).
- The LLM base URL (`LLM_BASE_URL`) is env-config only — set at deploy time, never from user input.

## 4. Secret stripping before LLM and PR body

Scan output that could ever leave the worker (LLM payload, PR body, evidence lines, stored claims) passes `lib/security/secrets.ts` — a gitleaks-style regex battery, applied to every string field:

| Pattern class | Examples |
|---|---|
| Generic key=value | `(api[_-]?key|secret|token|password|passwd|auth)["']?\s*[:=]\s*["'][^"']{8,}["']` |
| AWS | `AKIA[0-9A-Z]{16}` |
| GitHub | `gh[pousr]_[A-Za-z0-9]{36,}` |
| OpenAI/Anthropic/OpenRouter | `sk-[A-Za-z0-9-]{20,}` |
| Slack/Stripe/Google/Telegram/JWT | `xox[abprs]-...`, `sk_live_...`, `AIza...`, `[0-9]{8,10}:AA...`, `eyJhbGciOi...` |
| Private keys | `-----BEGIN (RSA|EC|OPENSSH|PGP) PRIVATE KEY-----` |
| Turso/libsql URLs with tokens | `libsql://[^?]+\?authToken=[^&\s]+` |

Matches are replaced with `[REDACTED]` before storage/transmission; a claim that was *entirely* a secret pattern is dropped. This protects against docs that contain example credentials (common in READMEs) — and it runs on the **claims side** (docs) and on the **symbols side** (`signature_hint`) and on the **LLM output** (a model echoing input) and on **PR bodies**.

## 5. Sanitize LLM output before applying to a PR

`lib/pr/sanitize.ts`, applied after zod (zod alone is not enough — a zod-valid string can still be an attack):

1. **Path traversal guard** (highest severity): `proposed_fix` may embed a target doc path; `doc_path` from extraction is repo-relative. Normalize with `path.posix.normalize`, then require `!p.startsWith('/') && !p.includes('..') && p.endsWith('.md')` and that the resolved path stays inside repo root. Reject `../`, absolute paths, `\\` (windows-style), URL-encoded traversal (`%2e%2e`), null bytes. Rejected ⇒ drift kept as `status='open'` without PR, logged server-side.
2. **Markdown sanitization**:
   - Strip raw HTML: `<script|<img|<iframe|<svg|<object|<embed|on\w+=` — remove tags, don't escape (PRs shouldn't carry HTML at all).
   - Strip javascript/data URI schemes in links: `javascript:`, `data:` (except `data:image/png;base64` — also dropped; docs PRs don't need it).
   - Strip `@mention`-style tags that ping strangers (`@[^\s]+` where the target is a GitHub team/user pattern) — keep only mentions of the repo owner.
   - Cap length 4000 chars, cap heading depth at `###`, collapse >3 consecutive newlines.
3. **Secret strip** (§4 battery) as the final pass — defense in depth against model echo.
4. Sanitization never mutates the *original* claim/citation text used for evidence display beyond redaction.

## 6. Rate limits

Table-backed (`rate_limits(key, window_start, count)`), atomic upsert:

- **Scans**: 10/day/repo free tier (key `scan:{repo_id}`, window 24h). Paid: 100/day.
- **PRs**: 5/month/repo free (key `pr:{repo_id}`, window 30d) — docs/pr-engine.md §6.
- **Webhook endpoints**: token-bucket per source IP (key `wh:{ip}`, 60/min) — DoS brake while still allowing GitHub's burst.
- **Server actions**: `startScan` additionally guards in-flight scans (one `running` scan per repo at a time — no queue floods).

## 7. IDOR: owner-scoped everything

Every table carries `owner_account_id` (the signing-in account). Every query in `lib/db/repo.ts` takes it from the **session**, never from a request parameter:

- `repos` rows are fetched `WHERE id = ? AND owner_account_id = ?`.
- `scans`/`drifts` are fetched through a join to `repos` so their owner scope is inherited — a drift of a scan of a repo you don't own is unreachable by construction, not by filtering after fetch.
- `/dashboard/repos/{id}` with someone else's id ⇒ 404 (not 403 — don't confirm existence).
- Server actions re-check ownership server-side on every mutation (`addRepo`, `startScan`, `dismissDrift`, `setThreshold`).
- API routes with machine auth (cron/webhook) scope by repo id embedded in the authenticated job/webhook payload, never by client-supplied ids alone.

## 8. Secrets hygiene (operational)

- Secrets live in `/home/z/my-project/.secrets/agent-m/*` (mode 0600) or Vercel encrypted env. Never in git, never in `.env` committed files (`.gitignore` covers `.env*`, `data/`, `.secrets/`).
- `.env.example` ships placeholder names only.
- Logs: structured, scrubbed by the §4 battery before emission; no request bodies logged.
- Error responses never echo env values or tokens (see docs/api.md error envelope).
