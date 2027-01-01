# Data Model

Turso (libSQL) in production, `file:` libSQL in local dev/CI — same client, same schema. Drizzle ORM, migrations via `drizzle-kit`.

Conventions:
- **IDs are ULIDs** (monotonic, lexicographically sortable, URL-safe). Generated in TS (`ulid` package), stored as TEXT.
- **Timestamps are epoch milliseconds** (INTEGER/BigInt) — unambiguous across SQLite/Turso, trivially sortable.
- All repo-scoped tables carry `owner_account_id` for IDOR scoping (docs/security.md §7).

## Tables

### accounts

The DocuDrift user (one per sign-in).

| col | type | notes |
|---|---|---|
| id | TEXT PK | ULID |
| email | TEXT | unique |
| gh_login | TEXT | GitHub login for display |
| created_at | INTEGER | epoch ms |

### repos

| col | type | notes |
|---|---|---|
| id | TEXT PK | ULID |
| owner_account_id | TEXT | FK → accounts.id, **indexed** |
| gh_owner | TEXT | GitHub org/user |
| gh_name | TEXT | repo name |
| default_branch | TEXT | resolved at add-repo |
| installed_at | INTEGER | epoch ms |
| plan | TEXT | `'free' \| 'paid'` default `'free'` |
| status | TEXT | `'active' \| 'disabled'` |

`UNIQUE(owner_account_id, gh_owner, gh_name)` — same repo, different accounts allowed (multiple people can watch the same repo; each gets their own scope).

### scans

| col | type | notes |
|---|---|---|
| id | TEXT PK | ULID (used in branch name `docudrift/fix-drift-<scan-id>`) |
| repo_id | TEXT | FK → repos.id, **indexed** |
| started_at | INTEGER | epoch ms |
| finished_at | INTEGER | epoch ms, null while running |
| status | TEXT | `'queued' \| 'running' \| 'finished' \| 'failed'` |
| symbols_count | INTEGER | |
| claims_count | INTEGER | |
| stats_json | TEXT | JSON: `{partial, truncatedSymbols, truncatedClaims, llmParseFailed, llmModel, promptVersion, prsOpened, staleDrifts, skippedExistingPR, durationMs}` |

Sweeper: scans `running` > 5 min ⇒ `failed` (docs/architecture.md §5.2).

### drifts

| col | type | notes |
|---|---|---|
| id | TEXT PK | ULID |
| scan_id | TEXT | FK → scans.id, **indexed** |
| doc_path | TEXT | repo-relative |
| doc_line | INTEGER | 1-based |
| code_path | TEXT | nullable — null when no code symbol resolved |
| code_line | INTEGER | nullable |
| category | TEXT | `'env' \| 'endpoint' \| 'symbol' \| 'cli' \| 'behavior'` |
| claim | TEXT | normalized claim text |
| code_reality | TEXT | what the code actually does/has |
| confidence | REAL | 0..1 |
| proposed_fix | TEXT | markdown, sanitized |
| pr_url | TEXT | nullable |
| pr_number | INTEGER | nullable |
| status | TEXT | `'open' \| 'pr_created' \| 'dismissed' \| 'applied'` |
| created_at | INTEGER | epoch ms |

`status` lifecycle: `open` (found, below PR threshold or awaiting) → `pr_created` (fix committed + PR open) → `applied` (PR merged by the human — detected lazily by PR state check, never by DocuDrift) / `dismissed` (user action).

### configs

One row per repo — install/mode/plumbing.

| col | type | notes |
|---|---|---|
| id | TEXT PK | ULID |
| repo_id | TEXT | FK → repos.id, UNIQUE |
| webhook_secret_encrypted | TEXT | AES-256-GCM ciphertext (Mode B), null in PAT mode |
| install_id | TEXT | GitHub App installation id, null ⇒ PAT mode (docs/architecture.md §6.3) |
| threshold | REAL | default 0.7, range 0.3–0.95 |

### rate_limits

Generic counter table for scan/PR quotas (docs/security.md §6, docs/pr-engine.md §6).

| col | type | notes |
|---|---|---|
| key | TEXT PK | e.g. `scan:{repo_id}`, `pr:{repo_id}`, `wh:{ip}` |
| window_start | INTEGER | epoch ms, window anchor |
| count | INTEGER | |

Upsert semantics: `INSERT ... ON CONFLICT(key) DO UPDATE` with window rollover when `now - window_start > window_length` (window length derived from key prefix: `scan`→24h, `pr`→30d, `wh`→1min).

## Drizzle sketch

```ts
// src/lib/db/schema.ts
import { sqliteTable, text, integer, real, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

export const accounts = sqliteTable('accounts', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  ghLogin: text('gh_login').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const repos = sqliteTable('repos', {
  id: text('id').primaryKey(),
  ownerAccountId: text('owner_account_id').notNull().references(() => accounts.id),
  ghOwner: text('gh_owner').notNull(),
  ghName: text('gh_name').notNull(),
  defaultBranch: text('default_branch').notNull().default('main'),
  installedAt: integer('installed_at').notNull(),
  plan: text('plan').notNull().default('free'),
  status: text('status').notNull().default('active'),
}, (t) => ({
  ownerIdx: index('idx_repos_owner').on(t.ownerAccountId),
  uniqRepo: uniqueIndex('uq_repos_owner_fullname').on(t.ownerAccountId, t.ghOwner, t.ghName),
}));

export const scans = sqliteTable('scans', {
  id: text('id').primaryKey(),
  repoId: text('repo_id').notNull().references(() => repos.id),
  startedAt: integer('started_at').notNull(),
  finishedAt: integer('finished_at'),
  status: text('status').notNull().default('queued'),
  symbolsCount: integer('symbols_count').notNull().default(0),
  claimsCount: integer('claims_count').notNull().default(0),
  statsJson: text('stats_json').notNull().default('{}'),
}, (t) => ({ repoIdx: index('idx_scans_repo_started').on(t.repoId, t.startedAt) }));

export const drifts = sqliteTable('drifts', {
  id: text('id').primaryKey(),
  scanId: text('scan_id').notNull().references(() => scans.id),
  docPath: text('doc_path').notNull(),
  docLine: integer('doc_line').notNull(),
  codePath: text('code_path'),
  codeLine: integer('code_line'),
  category: text('category').notNull(),
  claim: text('claim').notNull(),
  codeReality: text('code_reality').notNull(),
  confidence: real('confidence').notNull(),
  proposedFix: text('proposed_fix').notNull(),
  prUrl: text('pr_url'),
  prNumber: integer('pr_number'),
  status: text('status').notNull().default('open'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  scanIdx: index('idx_drifts_scan').on(t.scanId),
  statusIdx: index('idx_drifts_status').on(t.status),
}));

export const configs = sqliteTable('configs', {
  id: text('id').primaryKey(),
  repoId: text('repo_id').notNull().references(() => repos.id).unique(),
  webhookSecretEncrypted: text('webhook_secret_encrypted'),
  installId: text('install_id'),
  threshold: real('threshold').notNull().default(0.7),
});

export const rateLimits = sqliteTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStart: integer('window_start').notNull(),
  count: integer('count').notNull().default(0),
});
```

## Query patterns (owner-scoped, see docs/security.md §7)

- repos of a session: `WHERE owner_account_id = session.accountId`
- scan history of a repo: `JOIN repos ON ... WHERE repos.owner_account_id = ? AND repos.id = ?` ORDER BY `started_at DESC`
- drifts of a scan: `JOIN scans JOIN repos ... WHERE scans.id = ?`
- PR quota check: `rate_limits WHERE key = 'pr:{repo_id}'`
