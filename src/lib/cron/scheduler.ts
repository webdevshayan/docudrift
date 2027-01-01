import "server-only";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getDb, getClient } from "@/lib/db/client";
import { repos, scans, type Repo } from "@/lib/db/schema";
import { reapStaleScans } from "@/lib/db/repo";
import { peekRate } from "@/lib/security/ratelimit";

/**
 * Cron scheduler (docs/architecture.md §5.1): reap scans running >5min →
 * failed; enqueue repos due for a scan (rate-limited, one in-flight max).
 * The scan itself runs in /api/scan/run (cron safety net picks up queued rows).
 */

export const SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily per repo

export type TickResult = { reaped: string[]; enqueued: string[] };

export async function cronTick(now: number): Promise<TickResult> {
  const db = getDb();
  const reaped = await reapStaleScans(now);

  const allRepos = await db.select().from(repos).where(eq(repos.status, "active"));
  const enqueued: string[] = [];
  for (const repo of allRepos) {
    if (await enqueueScanIfDue(repo, now)) enqueued.push(repo.id);
  }
  return { reaped, enqueued };
}

/** Due = never scanned, or last scan started > interval ago; rate-limited. */
export async function enqueueScanIfDue(repo: Repo, now: number): Promise<boolean> {
  const db = getDb();
  const history = await db
    .select()
    .from(scans)
    .where(eq(scans.repoId, repo.id));
  const running = history.some((s) => s.status === "running" || s.status === "queued");
  if (running) return false;

  const last = history
    .map((s) => s.startedAt)
    .sort((a, b) => b - a)[0];
  if (last !== undefined && now - last < SCAN_INTERVAL_MS) return false;

  // Rate limit: 10/day free, 100/day paid (docs/security.md §6).
  const rate = await peekRate(getClient(), `scan:${repo.id}`, now, repo.plan);
  if (!rate.allowed) return false;

  await db.insert(scans).values({
    id: ulid(),
    repoId: repo.id,
    startedAt: now,
    finishedAt: null,
    status: "queued",
    symbolsCount: 0,
    claimsCount: 0,
    statsJson: "{}",
  });
  return true;
}
