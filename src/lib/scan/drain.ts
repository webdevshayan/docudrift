import "server-only";
import { asc, eq } from "drizzle-orm";
import { getDb, ensureDb } from "@/lib/db/client";
import { scans } from "@/lib/db/schema";
import { getRunningScanForRepo, getScanWithRepo, reapStaleScans } from "@/lib/db/repo";
import { runScan, type ScanDeps, type ScanOutcome } from "@/lib/scan/runner";

/**
 * Scan drain (production fixer round): serverless functions have no
 * background workers, so an enqueued scan only executes when something drains
 * it. Two drainers:
 * 1. The "Scan now" server action drains synchronously in the same request
 *    with a 55s budget (maxDuration=60 on the page segment), so small repos
 *    show results immediately.
 * 2. The scan-heartbeat workflow POSTs /api/scan/run with `{}` every 2
 *    minutes (Vercel Hobby crons cap at 1/day) — drain mode picks up queued
 *    scans as the safety net.
 * Every runScan is deadline-aware and always reaches a terminal state
 * (finished/partial or failed) — no scan is ever left stuck in `running` by
 * the drain itself.
 */

/** Budget for the synchronous drain inside a server action (maxDuration 60). */
export const DRAIN_BUDGET_MS = 55_000;
/** Minimum remaining budget worth starting another scan for. */
export const MIN_SLICE_MS = 10_000;

export type DrainDeps = Pick<ScanDeps, "fetchImpl" | "llm">;

export type DrainResult = {
  drained: number;
  skippedQueued: number;
  outcomes: ScanOutcome[];
};

/** Run one specific scan within the given wall-clock budget. */
export async function drainScanNow(scanId: string, budgetMs: number = DRAIN_BUDGET_MS, deps?: DrainDeps & Pick<ScanDeps, "now">): Promise<ScanOutcome> {
  return runScan(scanId, { ...deps, deadlineMs: budgetMs });
}

/**
 * Drain queued scans, oldest first, within the total budget. Scans whose repo
 * already has a running scan are skipped (not counted as drained).
 */
export async function drainQueuedScans(opts?: {
  budgetMs?: number;
  maxScans?: number;
  deps?: DrainDeps;
  now?: () => number;
}): Promise<DrainResult> {
  await ensureDb();
  const now = opts?.now ?? (() => Date.now());
  const budgetMs = opts?.budgetMs ?? DRAIN_BUDGET_MS;
  const maxScans = opts?.maxScans ?? 3;
  const deadline = now() + budgetMs;

  const result: DrainResult = { drained: 0, skippedQueued: 0, outcomes: [] };
  const db = getDb();

  // Self-healing first: scans stuck in `running` (e.g. a function killed at
  // the 60s cap) are reaped to failed per docs/architecture.md §5.2, so the
  // dashboard never shows a phantom in-flight scan and the user can rescan.
  await reapStaleScans(now());

  const queued = await db
    .select({ id: scans.id, repoId: scans.repoId })
    .from(scans)
    .where(eq(scans.status, "queued"))
    .orderBy(asc(scans.startedAt))
    .limit(maxScans * 2); // headroom for skips

  for (const row of queued) {
    if (!row) continue;
    const remaining = deadline - now();
    if (remaining < MIN_SLICE_MS || result.drained >= maxScans) break;
    const running = await getRunningScanForRepo(row.repoId);
    if (running) {
      result.skippedQueued += 1;
      continue;
    }
    const loaded = await getScanWithRepo(row.id);
    if (!loaded) continue;
    const outcome = await runScan(row.id, { ...opts?.deps, deadlineMs: remaining });
    result.outcomes.push(outcome);
    result.drained += 1;
  }
  return result;
}
