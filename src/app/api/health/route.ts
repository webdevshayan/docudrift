import { NextResponse } from "next/server";
import { ensureDb, getClient, isDbDegraded } from "@/lib/db/client";
import { isLlmConfigured, APP_VERSION } from "@/lib/config/env";

export const dynamic = "force-dynamic";

/**
 * GET /api/health (docs/api.md §3): { ok, db, degraded, llm, version }.
 * 200 even when the LLM is unconfigured (degrades, doesn't die); 503 when the
 * DB is unreachable. file:/tmp fallback in a serverless runtime reports
 * degraded:true instead of crashing.
 */
export async function GET() {
  let db = false;
  try {
    await ensureDb();
    await getClient().execute("SELECT 1");
    db = true;
  } catch {
    db = false;
  }
  const degraded = isDbDegraded() || !db;
  const body = {
    ok: db,
    db,
    degraded,
    llm: isLlmConfigured() ? "configured" : "missing",
    version: APP_VERSION,
  };
  return NextResponse.json(body, { status: db ? 200 : 503 });
}
