import type { Client } from "@libsql/client";

/**
 * Idempotent DDL — the deploy-time migration surface (docs/data-model.md).
 * Every statement is CREATE ... IF NOT EXISTS so it can run on every boot and
 * in CI. Mirrors src/lib/db/schema.ts column-for-column. SQLite dialect only
 * (no ::float casts, no Postgres-isms).
 */
const STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL,
    gh_login TEXT NOT NULL,
    gh_token_encrypted TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_accounts_email ON accounts (email)`,
  `CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY NOT NULL,
    owner_account_id TEXT NOT NULL REFERENCES accounts(id),
    gh_owner TEXT NOT NULL,
    gh_name TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    installed_at INTEGER NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'active'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_repos_owner ON repos (owner_account_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_repos_owner_fullname ON repos (owner_account_id, gh_owner, gh_name)`,
  `CREATE TABLE IF NOT EXISTS scans (
    id TEXT PRIMARY KEY NOT NULL,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    symbols_count INTEGER NOT NULL DEFAULT 0,
    claims_count INTEGER NOT NULL DEFAULT 0,
    stats_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scans_repo_started ON scans (repo_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS drifts (
    id TEXT PRIMARY KEY NOT NULL,
    scan_id TEXT NOT NULL REFERENCES scans(id),
    doc_path TEXT NOT NULL,
    doc_line INTEGER NOT NULL,
    code_path TEXT,
    code_line INTEGER,
    category TEXT NOT NULL,
    claim TEXT NOT NULL,
    code_reality TEXT NOT NULL,
    confidence REAL NOT NULL,
    proposed_fix TEXT NOT NULL,
    pr_url TEXT,
    pr_number INTEGER,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drifts_scan ON drifts (scan_id)`,
  `CREATE INDEX IF NOT EXISTS idx_drifts_status ON drifts (status)`,
  `CREATE TABLE IF NOT EXISTS configs (
    id TEXT PRIMARY KEY NOT NULL,
    repo_id TEXT NOT NULL REFERENCES repos(id),
    webhook_secret_encrypted TEXT,
    install_id TEXT,
    threshold REAL NOT NULL DEFAULT 0.7
  )`,
  `CREATE INDEX IF NOT EXISTS idx_configs_repo ON configs (repo_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_configs_repo ON configs (repo_id)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0
  )`,
];

export async function ensureSchema(client: Client): Promise<void> {
  try {
    await client.execute("PRAGMA journal_mode = WAL");
  } catch {
    // WAL unsupported on some remote transports — harmless.
  }
  for (const stmt of STATEMENTS) {
    await client.execute(stmt);
  }
}
