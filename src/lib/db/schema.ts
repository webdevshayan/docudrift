import { sqliteTable, text, integer, real, uniqueIndex, index } from "drizzle-orm/sqlite-core";

/**
 * Schema per docs/data-model.md. ULID text ids, epoch-ms integer timestamps.
 * Every repo-scoped table carries owner_account_id for IDOR scoping
 * (docs/security.md §7). One deliberate addition beyond the sketch:
 * accounts.gh_token_encrypted — docs/security.md §2 allows the user row as the
 * token store ("stored in configs (or the user row)"); the PAT is per-account,
 * so the account row is the correct scope.
 */

export const accounts = sqliteTable("accounts", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  ghLogin: text("gh_login").notNull(),
  ghTokenEncrypted: text("gh_token_encrypted"),
  createdAt: integer("created_at").notNull(),
});

export const repos = sqliteTable(
  "repos",
  {
    id: text("id").primaryKey(),
    ownerAccountId: text("owner_account_id")
      .notNull()
      .references(() => accounts.id),
    ghOwner: text("gh_owner").notNull(),
    ghName: text("gh_name").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    installedAt: integer("installed_at").notNull(),
    plan: text("plan").notNull().default("free"),
    status: text("status").notNull().default("active"),
  },
  (t) => ({
    ownerIdx: index("idx_repos_owner").on(t.ownerAccountId),
    uniqRepo: uniqueIndex("uq_repos_owner_fullname").on(t.ownerAccountId, t.ghOwner, t.ghName),
  }),
);

export const scans = sqliteTable(
  "scans",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    status: text("status").notNull().default("queued"),
    symbolsCount: integer("symbols_count").notNull().default(0),
    claimsCount: integer("claims_count").notNull().default(0),
    statsJson: text("stats_json").notNull().default("{}"),
  },
  (t) => ({ repoIdx: index("idx_scans_repo_started").on(t.repoId, t.startedAt) }),
);

export const drifts = sqliteTable(
  "drifts",
  {
    id: text("id").primaryKey(),
    scanId: text("scan_id")
      .notNull()
      .references(() => scans.id),
    docPath: text("doc_path").notNull(),
    docLine: integer("doc_line").notNull(),
    codePath: text("code_path"),
    codeLine: integer("code_line"),
    category: text("category").notNull(),
    claim: text("claim").notNull(),
    codeReality: text("code_reality").notNull(),
    confidence: real("confidence").notNull(),
    proposedFix: text("proposed_fix").notNull(),
    prUrl: text("pr_url"),
    prNumber: integer("pr_number"),
    status: text("status").notNull().default("open"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    scanIdx: index("idx_drifts_scan").on(t.scanId),
    statusIdx: index("idx_drifts_status").on(t.status),
  }),
);

export const configs = sqliteTable(
  "configs",
  {
    id: text("id").primaryKey(),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id)
      .unique(),
    webhookSecretEncrypted: text("webhook_secret_encrypted"),
    installId: text("install_id"),
    threshold: real("threshold").notNull().default(0.7),
  },
  (t) => ({ repoIdx: index("idx_configs_repo").on(t.repoId) }),
);

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: integer("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

export type Account = typeof accounts.$inferSelect;
export type Repo = typeof repos.$inferSelect;
export type Scan = typeof scans.$inferSelect;
export type Drift = typeof drifts.$inferSelect;
export type Config = typeof configs.$inferSelect;

export const DRIFT_CATEGORIES = ["env", "endpoint", "symbol", "cli", "behavior"] as const;
export type DriftCategory = (typeof DRIFT_CATEGORIES)[number];

export const DRIFT_STATUSES = ["open", "pr_created", "dismissed", "applied"] as const;
export type DriftStatus = (typeof DRIFT_STATUSES)[number];
