import { NextRequest, NextResponse } from "next/server";
import { isCronSecretConfigured, requireEnv } from "@/lib/config/env";
import { ensureDb } from "@/lib/db/client";
import { cronTick } from "@/lib/cron/scheduler";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/cron/tick (docs/api.md §3): sweeper + scheduler, Bearer
 * CRON_SECRET. Reaps scans running >5min → failed; enqueues repos due for a
 * scan. Wired to vercel.json cron schedule.
 */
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

export async function POST(req: NextRequest) {
  if (!timingSafeBearer(req)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized", message: "Missing or invalid bearer token." },
      { status: 401 },
    );
  }
  await ensureDb();
  const { reaped, enqueued } = await cronTick(Date.now());
  return NextResponse.json({ ok: true, reaped: reaped.length, enqueued: enqueued.length });
}
