import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { getDb, getClient } from "./client";
import { accounts, configs, drifts, repos, scans, type Account, type Config, type Drift, type Repo, type Scan } from "./schema";
import { ulid } from "ulid";

/**
 * Typed data access, owner-scoped from the SESSION (docs/security.md §7).
 * Every query takes accountId from the caller's session — never from a
 * request parameter. scans/drifts are fetched through joins to repos so their
 * owner scope is inherited by construction.
 */

export async function getAccount(accountId: string): Promise<Account | null> {
  const db = getDb();
  const rows = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
  return rows[0] ?? null;
}

export async function getAccountByEmail(email: string): Promise<Account | null> {
  const db = getDb();
  const rows = await db.select().from(accounts).where(eq(accounts.email, email)).limit(1);
  return rows[0] ?? null;
}

export async function upsertAccountByEmail(input: { email: string; ghLogin: string; ghTokenEncrypted: string | null; now: number }): Promise<Account> {
  const db = getDb();
  const existing = await getAccountByEmail(input.email);
  if (existing) {
    await db
      .update(accounts)
      .set({ ghLogin: input.ghLogin, ghTokenEncrypted: input.ghTokenEncrypted })
      .where(eq(accounts.id, existing.id));
    return { ...existing, ghLogin: input.ghLogin, ghTokenEncrypted: input.ghTokenEncrypted };
  }
  const row: Account = {
    id: ulid(),
    email: input.email,
    ghLogin: input.ghLogin,
    ghTokenEncrypted: input.ghTokenEncrypted,
    createdAt: input.now,
  };
  await db.insert(accounts).values(row);
  return row;
}

// ---- repos ---------------------------------------------------------------

export type RepoWithStats = Repo & { lastScan: Scan | null; openDrifts: number };

/**
 * One statement for the whole dashboard listing: repos LEFT JOINed with (a)
 * each repo's latest scan (correlated ORDER BY … LIMIT 1 subquery, served by
 * idx_scans_repo_started) and (b) grouped open-drift counts. Raw SQL because
 * Drizzle can't express the two independent aggregates in a single typed
 * query — this keeps it at O(1) round-trips instead of 1 + 2N (see
 * test/integration/list-repos-n-plus-one.test.ts).
 */
export async function listReposForOwner(accountId: string): Promise<RepoWithStats[]> {
  const client = getClient();
  const res = await client.execute({
    sql: `SELECT r.id, r.owner_account_id, r.gh_owner, r.gh_name, r.default_branch,
                 r.installed_at, r.plan, r.status,
                 ls.id AS ls_id, ls.repo_id AS ls_repo_id, ls.started_at AS ls_started_at,
                 ls.finished_at AS ls_finished_at, ls.status AS ls_status,
                 ls.symbols_count AS ls_symbols_count, ls.claims_count AS ls_claims_count,
                 ls.stats_json AS ls_stats_json,
                 COALESCE(dc.open_drifts, 0) AS open_drifts
          FROM repos r
          LEFT JOIN scans ls ON ls.id = (
            SELECT s.id FROM scans s WHERE s.repo_id = r.id
            ORDER BY s.started_at DESC LIMIT 1
          )
          LEFT JOIN (
            SELECT sc.repo_id AS repo_id, COUNT(*) AS open_drifts
            FROM drifts d INNER JOIN scans sc ON d.scan_id = sc.id
            WHERE d.status = 'open'
            GROUP BY sc.repo_id
          ) dc ON dc.repo_id = r.id
          WHERE r.owner_account_id = ?
          ORDER BY r.installed_at DESC`,
    args: [accountId],
  });
  return res.rows.map((row) => {
    const repo: Repo = {
      id: String(row.id),
      ownerAccountId: String(row.owner_account_id),
      ghOwner: String(row.gh_owner),
      ghName: String(row.gh_name),
      defaultBranch: String(row.default_branch),
      installedAt: Number(row.installed_at),
      plan: String(row.plan),
      status: String(row.status),
    };
    const lastScan: Scan | null =
      row.ls_id === null
        ? null
        : {
            id: String(row.ls_id),
            repoId: String(row.ls_repo_id),
            startedAt: Number(row.ls_started_at),
            finishedAt: row.ls_finished_at === null ? null : Number(row.ls_finished_at),
            status: String(row.ls_status),
            symbolsCount: Number(row.ls_symbols_count),
            claimsCount: Number(row.ls_claims_count),
            statsJson: String(row.ls_stats_json),
          };
    return { ...repo, lastScan, openDrifts: Number(row.open_drifts) };
  });
}

/** Owner-scoped repo fetch — foreign ids return null (404 upstream). */
export async function getRepoForOwner(accountId: string, repoId: string): Promise<Repo | null> {
  const db = getDb();
  const rows = await db
    .select()
    .from(repos)
    .where(and(eq(repos.id, repoId), eq(repos.ownerAccountId, accountId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getRepoByFullName(owner: string, name: string): Promise<Repo | null> {
  const db = getDb();
  const rows = await db.select().from(repos).where(and(eq(repos.ghOwner, owner), eq(repos.ghName, name))).limit(1);
  return rows[0] ?? null;
}

/**
 * Machine-path repo fetch — for cron/webhook/API callers whose repo id came
 * from an authenticated job or webhook payload, not from client parameters
 * (docs/security.md §7). UI callers must use getRepoForOwner.
 */
export async function getRepoByIdForMachine(repoId: string): Promise<Repo | null> {
  const db = getDb();
  const rows = await db.select().from(repos).where(eq(repos.id, repoId)).limit(1);
  return rows[0] ?? null;
}

export async function insertRepo(input: { ownerAccountId: string; ghOwner: string; ghName: string; defaultBranch: string; now: number }): Promise<Repo> {
  const db = getDb();
  const row: Repo = {
    id: ulid(),
    ownerAccountId: input.ownerAccountId,
    ghOwner: input.ghOwner,
    ghName: input.ghName,
    defaultBranch: input.defaultBranch,
    installedAt: input.now,
    plan: "free",
    status: "active",
  };
  await db.insert(repos).values(row);
  return row;
}

export async function insertConfigForRepo(repoId: string): Promise<Config> {
  const db = getDb();
  const row: Config = { id: ulid(), repoId, webhookSecretEncrypted: null, installId: null, threshold: 0.7 };
  await db.insert(configs).values(row);
  return row;
}

export async function getConfigForRepo(repoId: string): Promise<Config | null> {
  const db = getDb();
  const rows = await db.select().from(configs).where(eq(configs.repoId, repoId)).limit(1);
  return rows[0] ?? null;
}

/** Owner-scoped threshold update (docs/api.md setThreshold). */
export async function setThresholdForOwner(accountId: string, repoId: string, threshold: number): Promise<boolean> {
  const repo = await getRepoForOwner(accountId, repoId);
  if (!repo) return false;
  const db = getDb();
  const existing = await getConfigForRepo(repoId);
  if (existing) {
    await db.update(configs).set({ threshold }).where(eq(configs.id, existing.id));
  } else {
    await db.insert(configs).values({ id: ulid(), repoId, threshold, webhookSecretEncrypted: null, installId: null });
  }
  return true;
}

export async function setRepoStatusDisabled(repoId: string): Promise<void> {
  const db = getDb();
  await db.update(repos).set({ status: "disabled" }).where(eq(repos.id, repoId));
}

/** App-mode plumbing (docs/architecture.md §6.3): install_id != null ⇒ App. */
export async function setInstallId(repoId: string, installId: string): Promise<void> {
  const db = getDb();
  const existing = await getConfigForRepo(repoId);
  if (existing) {
    await db.update(configs).set({ installId }).where(eq(configs.id, existing.id));
  } else {
    await db.insert(configs).values({ id: ulid(), repoId, installId, webhookSecretEncrypted: null, threshold: 0.7 });
  }
}

// ---- scans ---------------------------------------------------------------

export async function listScansForOwner(accountId: string, repoId: string, limit = 25): Promise<Scan[]> {
  const repo = await getRepoForOwner(accountId, repoId);
  if (!repo) return [];
  const db = getDb();
  return db.select().from(scans).where(eq(scans.repoId, repoId)).orderBy(desc(scans.startedAt)).limit(limit);
}

export async function getScanForOwner(accountId: string, repoId: string, scanId: string): Promise<Scan | null> {
  const repo = await getRepoForOwner(accountId, repoId);
  if (!repo) return null;
  const db = getDb();
  const rows = await db
    .select()
    .from(scans)
    .where(and(eq(scans.id, scanId), eq(scans.repoId, repoId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function insertScan(input: { repoId: string; now: number; status?: Scan["status"] }): Promise<Scan> {
  const db = getDb();
  const row: Scan = {
    id: ulid(),
    repoId: input.repoId,
    startedAt: input.now,
    finishedAt: null,
    status: input.status ?? "queued",
    symbolsCount: 0,
    claimsCount: 0,
    statsJson: "{}",
  };
  await db.insert(scans).values(row);
  return row;
}

export async function getScanById(scanId: string): Promise<Scan | null> {
  const db = getDb();
  const rows = await db.select().from(scans).where(eq(scans.id, scanId)).limit(1);
  return rows[0] ?? null;
}

/** Machine-path scan fetch (job payload / webhook), joined to repo. */
export async function getScanWithRepo(scanId: string): Promise<{ scan: Scan; repo: Repo } | null> {
  const db = getDb();
  const rows = await db
    .select({ scan: scans, repo: repos })
    .from(scans)
    .innerJoin(repos, eq(scans.repoId, repos.id))
    .where(eq(scans.id, scanId))
    .limit(1);
  return rows[0] ?? null;
}

export async function getRunningScanForRepo(repoId: string): Promise<Scan | null> {
  const db = getDb();
  const rows = await db
    .select()
    .from(scans)
    .where(and(eq(scans.repoId, repoId), eq(scans.status, "running")))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Atomically claim a queued scan for execution (docs/security.md §6 in-flight
 * guard). One statement closes the TOCTOU window between "check for a running
 * scan" and "mark running": the UPDATE only lands when the scan is still
 * queued AND no other scan of the same repo is running, so two concurrent
 * drainers (user "Scan now" + heartbeat pulse) can never both run the same
 * repo. Raw SQL on the libsql client — Drizzle has no RETURNING-upsert here.
 */
export async function claimScanForRun(scanId: string): Promise<boolean> {
  const client = getClient();
  const res = await client.execute({
    sql: `UPDATE scans SET status = 'running'
          WHERE id = ? AND status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM scans other
              WHERE other.repo_id = (SELECT repo_id FROM scans self WHERE self.id = ?)
                AND other.status = 'running' AND other.id != ?
            )
          RETURNING id`,
    args: [scanId, scanId, scanId],
  });
  return res.rows.length > 0;
}

export async function updateScan(scanId: string, patch: Partial<Omit<Scan, "id">>): Promise<void> {
  const db = getDb();
  await db.update(scans).set(patch).where(eq(scans.id, scanId));
}

/** Sweeper input (docs/architecture.md §5.2): running > 5min ⇒ failed. */
export async function reapStaleScans(now: number, maxAgeMs = 5 * 60 * 1000): Promise<string[]> {
  const db = getDb();
  const stale = await db.select().from(scans).where(eq(scans.status, "running"));
  const reaped: string[] = [];
  for (const s of stale) {
    if (now - s.startedAt > maxAgeMs) {
      await db
        .update(scans)
        .set({ status: "failed", finishedAt: now, statsJson: JSON.stringify({ ...(safeParseStats(s.statsJson)), reaped: true }) })
        .where(eq(scans.id, s.id));
      reaped.push(s.id);
    }
  }
  return reaped;
}

// ---- drifts ---------------------------------------------------------------

export async function listDriftsForScan(scanId: string): Promise<Drift[]> {
  const db = getDb();
  return db.select().from(drifts).where(eq(drifts.scanId, scanId)).orderBy(desc(drifts.confidence));
}

/** Owner-scoped drift fetch via scan→repo join (docs/security.md §7). */
export async function listDriftsForOwner(accountId: string, repoId: string, scanId: string): Promise<Drift[]> {
  const scan = await getScanForOwner(accountId, repoId, scanId);
  if (!scan) return [];
  return listDriftsForScan(scanId);
}

export async function getDriftForOwner(accountId: string, driftId: string): Promise<Drift | null> {
  const db = getDb();
  const rows = await db
    .select({ drift: drifts })
    .from(drifts)
    .innerJoin(scans, eq(drifts.scanId, scans.id))
    .innerJoin(repos, eq(scans.repoId, repos.id))
    .where(and(eq(drifts.id, driftId), eq(repos.ownerAccountId, accountId)))
    .limit(1);
  return rows[0]?.drift ?? null;
}

export async function insertDrifts(rows: Array<Omit<Drift, "id">>): Promise<void> {
  if (rows.length === 0) return;
  const db = getDb();
  await db.insert(drifts).values(rows.map((r) => ({ ...r, id: ulid() })));
}

export async function updateDrift(driftId: string, patch: Partial<Omit<Drift, "id">>): Promise<void> {
  const db = getDb();
  await db.update(drifts).set(patch).where(eq(drifts.id, driftId));
}

/** Dismiss (docs/api.md dismissDrift) — ownership via scan→repo join. */
export async function dismissDriftForOwner(accountId: string, driftId: string): Promise<boolean> {
  const drift = await getDriftForOwner(accountId, driftId);
  if (!drift) return false;
  await updateDrift(driftId, { status: "dismissed" });
  return true;
}

// ---- helpers ---------------------------------------------------------------

export function safeParseStats(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
