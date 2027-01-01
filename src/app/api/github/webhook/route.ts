import { NextRequest, NextResponse } from "next/server";
import { isWebhookConfigured, requireEnv } from "@/lib/config/env";
import { verifyWebhook } from "@/lib/github/webhook";
import { ensureDb, getClient } from "@/lib/db/client";
import { getRepoByFullName, setInstallId, setRepoStatusDisabled, getRunningScanForRepo, insertScan } from "@/lib/db/repo";
import { consumeRate } from "@/lib/security/ratelimit";

export const dynamic = "force-dynamic";

/**
 * POST /api/github/webhook (docs/api.md §3, docs/security.md §1).
 * HMAC-SHA256 timing-safe verification on every request; 503 when
 * WEBHOOK_SECRET is unset (App not registered yet); events: push (enqueue
 * scan), installation (upsert/disable repos). Always 200/202 — no heavy work.
 */
export async function POST(req: NextRequest) {
  if (!isWebhookConfigured()) {
    return NextResponse.json(
      { ok: false, error: "webhook_not_configured", message: "webhook not configured" },
      { status: 503 },
    );
  }

  const rawBody = Buffer.from(await req.arrayBuffer());
  const result = verifyWebhook({
    secret: requireEnv("WEBHOOK_SECRET"),
    rawBody,
    signature: req.headers.get("x-hub-signature-256"),
    event: req.headers.get("x-github-event"),
    delivery: req.headers.get("x-github-delivery"),
    now: Date.now(),
  });
  if (!result.ok) {
    const status = result.code === "webhook_not_configured" ? 503 : result.code === "replayed" || result.code === "bad_event" ? 400 : 401;
    return NextResponse.json({ ok: false, error: result.code, message: result.message }, { status });
  }

  // Burst brake (docs/security.md §6): 60 verified deliveries/min per source
  // IP. Applied AFTER HMAC verification so unsigned floods can never fill the
  // bucket of GitHub's real source IPs — only authenticated traffic counts.
  await ensureDb();
  const sourceIp =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
  const burst = await consumeRate(getClient(), `wh:${sourceIp}`, Date.now());
  if (!burst.allowed) {
    return NextResponse.json(
      { ok: false, error: "rate_limited", message: `Webhook burst limit reached (${burst.limit}/min). Resets at ${new Date(burst.resetAt).toISOString()}.` },
      { status: 429 },
    );
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_input", message: "invalid payload" }, { status: 400 });
  }

  if (result.event === "push") {
    const repository = payload.repository as { full_name?: string } | undefined;
    if (!repository?.full_name) return NextResponse.json({ ok: true });
    const [ghOwner, ghName] = repository.full_name.split("/");
    if (!ghOwner || !ghName) return NextResponse.json({ ok: true });
    const repoRow = await getRepoByFullName(ghOwner, ghName);
    if (!repoRow) return NextResponse.json({ ok: true }); // not watching this repo
    const running = await getRunningScanForRepo(repoRow.id);
    if (running) return NextResponse.json({ ok: true });
    // Consume (not peek) the scan quota — a peek-only check never increments
    // the counter, so repeated pushes could enqueue unlimited scans past the
    // daily cap (docs/security.md §6). The 10/day budget belongs to enqueues.
    const rate = await consumeRate(getClient(), `scan:${repoRow.id}`, Date.now(), { plan: repoRow.plan });
    if (!rate.allowed) {
      // silently no-op on limit with 202 (docs/api.md)
      return NextResponse.json({ ok: true, skipped: "rate_limited" }, { status: 202 });
    }
    await insertScan({ repoId: repoRow.id, now: Date.now(), status: "queued" });
    return NextResponse.json({ ok: true, enqueued: true }, { status: 202 });
  }

  // installation event — App mode is gated (docs/architecture.md §6.2):
  // installs link to existing watched repos (configs.install_id) and never
  // create rows outside the owner-scoped account model.
  const action = payload.action as string | undefined;
  const installation = payload.installation as { id?: number } | undefined;
  const repositories = (payload.repositories ?? payload.repository) as Array<{ full_name?: string }> | { full_name?: string } | undefined;
  const repoList = Array.isArray(repositories) ? repositories : repositories ? [repositories] : [];
  if (action === "created" && installation?.id) {
    for (const r of repoList) {
      const fullName = r.full_name ?? "";
      const [ghOwner, ghName] = fullName.split("/");
      if (!ghOwner || !ghName) continue;
      const existing = await getRepoByFullName(ghOwner, ghName);
      if (existing) await setInstallId(existing.id, String(installation.id));
    }
    return NextResponse.json({ ok: true }, { status: 200 });
  }
  if (action === "deleted") {
    for (const r of repoList) {
      const fullName = r.full_name ?? "";
      const [ghOwner, ghName] = fullName.split("/");
      if (!ghOwner || !ghName) continue;
      const existing = await getRepoByFullName(ghOwner, ghName);
      if (existing) await setRepoStatusDisabled(existing.id);
    }
    return NextResponse.json({ ok: true }, { status: 200 });
  }
  return NextResponse.json({ ok: true });
}
