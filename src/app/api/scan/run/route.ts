import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isCronSecretConfigured, requireEnv } from "@/lib/config/env";
import { ensureDb, getClient } from "@/lib/db/client";
import { getScanById, getRunningScanForRepo, insertScan, getRepoByIdForMachine } from "@/lib/db/repo";
import { runScan } from "@/lib/scan/runner";
import { drainQueuedScans } from "@/lib/scan/drain";
import { peekRate, consumeRate } from "@/lib/security/ratelimit";

export const dynamic = "force-dynamic";
// Full scans run inside this function — cap matches Vercel Hobby (60s); the
// scan pipeline is deadline-aware and persists partial state before returning.
export const maxDuration = 60;

/**
 * POST /api/scan/run (docs/api.md §3). Auth: Bearer CRON_SECRET
 * (constant-time). Modes:
 * - `{}` (drain mode, used by the scan-heartbeat workflow): execute queued
 *   scans, oldest first, within the request budget.
 * - `{ scanId }` executes that queued scan (cron safety net).
 * - `{ repoId }` starts a scan for a repo (manual trigger), subject to the
 *   same rate limit + in-flight guard.
 */
const BodySchema = z.union([
  z.object({ scanId: z.string().min(10).max(64) }),
  z.object({ repoId: z.string().min(10).max(64) }),
  z.object({}).passthrough(), // drain mode: empty (or unknown-field) body
]);

function timingSafeBearer(req: NextRequest): boolean {
  if (!isCronSecretConfigured()) return false;
  const header = req.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = header.slice(7);
  const secret = requireEnv("CRON_SECRET");
  if (provided.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) {
    diff |= provided.charCodeAt(i) ^ secret.charCodeAt(i);
  }
  return diff === 0;
}

function errorEnvelope(error: string, message: string, status: number, requestId?: string) {
  return NextResponse.json({ ok: false, error, message, ...(requestId ? { requestId } : {}) }, { status });
}

function outcomeBody(outcome: Awaited<ReturnType<typeof runScan>>) {
  return {
    ok: true,
    scanId: outcome.scanId,
    status: outcome.status,
    symbolsCount: outcome.symbolsCount,
    claimsCount: outcome.claimsCount,
    driftsCount: outcome.driftsCount,
    prsOpened: outcome.prsOpened,
    stats: outcome.stats,
  };
}

export async function POST(req: NextRequest) {
  if (!timingSafeBearer(req)) {
    return errorEnvelope("unauthorized", "Missing or invalid bearer token.", 401);
  }
  await ensureDb();
  let body: unknown = {};
  try {
    const text = await req.text();
    if (text.trim().length > 0) body = JSON.parse(text);
  } catch {
    return errorEnvelope("invalid_input", "Body must be JSON.", 400);
  }
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) {
    return errorEnvelope("invalid_input", "Provide scanId, repoId, or an empty body for drain mode.", 400);
  }
  const data = parsed.data as Record<string, unknown>;

  // Drain mode: no scanId/repoId — execute queued scans (heartbeat safety
  // net). Budget stays well under the 55s curl window so the pulse always
  // gets its 200; at most 2 scans per pulse, backlog clears over pulses.
  if (!("scanId" in data) && !("repoId" in data)) {
    const result = await drainQueuedScans({ budgetMs: 45_000, maxScans: 2 });
    return NextResponse.json({ ok: true, drained: result.drained, skippedQueued: result.skippedQueued, results: result.outcomes });
  }

  if ("scanId" in data) {
    const scan = await getScanById(String(data.scanId));
    if (!scan) return errorEnvelope("not_found", "Scan not found.", 404);
    if (scan.status === "finished" || scan.status === "failed") {
      return errorEnvelope("invalid_input", `Scan already ${scan.status}.`, 400);
    }
    const outcome = await runScan(scan.id, { deadlineMs: 55_000 });
    if (outcome.status === "failed") {
      return NextResponse.json({ ok: false, error: "internal", message: "Scan failed; retry via cron.", scanId: outcome.scanId }, { status: 500 });
    }
    return NextResponse.json(outcomeBody(outcome));
  }

  // repoId mode — manual trigger, same guards as the server action. Scopes by
  // the authenticated job payload's repo id, never client-supplied owner data
  // (docs/security.md §7 machine-auth rule).
  const repo = String(data.repoId);
  const existing = await getRunningScanForRepo(repo);
  if (existing) return errorEnvelope("scan_in_flight", "A scan is already running for this repo.", 409);
  const repoRow = await getRepoByIdForMachine(repo);
  if (!repoRow) return errorEnvelope("not_found", "Repository not found.", 404);
  const rate = await peekRate(getClient(), `scan:${repo}`, Date.now(), repoRow.plan);
  if (!rate.allowed) {
    return errorEnvelope("rate_limited", `Scan limit reached (${rate.limit}/day). Resets at ${new Date(rate.resetAt).toISOString()}.`, 429);
  }
  await consumeRate(getClient(), `scan:${repo}`, Date.now(), { plan: repoRow.plan });
  const scan = await insertScan({ repoId: repo, now: Date.now(), status: "queued" });
  const outcome = await runScan(scan.id, { deadlineMs: 55_000 });
  return NextResponse.json(outcomeBody(outcome));
}
