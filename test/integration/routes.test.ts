import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { ulid } from "ulid";

/**
 * Route-level integration: /api/health, /api/cron/tick (sweeper + scheduler
 * with a frozen clock), /api/scan/run auth envelope — all offline.
 */
process.env.SESSION_SECRET = "routes-test-session-secret-routes-test-32b";
process.env.CRON_SECRET = "routes-test-cron-secret-value";
process.env.DATABASE_URL = "file:/tmp/docudrift-routes-test.db";

const bearer = (secret: string) =>
  new NextRequest("http://localhost/api/cron/tick", { method: "POST", headers: { authorization: `Bearer ${secret}` } });

describe("GET /api/health (docs/api.md §3)", () => {
  it("returns ok:true/db:true with a reachable file DB", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-health");
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; db: boolean; degraded: boolean; llm: string; version: string };
    expect(body.ok).toBe(true);
    expect(body.db).toBe(true);
    expect(typeof body.degraded).toBe("boolean");
    expect(["configured", "missing"]).toContain(body.llm);
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("503 when the DB is unreachable (never crashes)", async () => {
    const { __setClientForTests } = await import("@/lib/db/client");
    // point the singleton at an unusable client
    __setClientForTests({
      execute: async () => {
        throw new Error("db down");
      },
    } as never);
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; db: boolean };
    expect(body.ok).toBe(false);
    expect(body.db).toBe(false);
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-health-recovered");
  });
});

describe("POST /api/cron/tick (docs/api.md §3)", () => {
  it("401 without the bearer", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-cron");
    const { POST } = await import("@/app/api/cron/tick/route");
    const res = await POST(new NextRequest("http://localhost/api/cron/tick", { method: "POST" }));
    expect(res.status).toBe(401);
  });

  it("reaps scans running >5min → failed and enqueues due repos (frozen clock)", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-cron2");
    const { getDb } = await import("@/lib/db/client");
    const { accounts, repos, scans, configs } = await import("@/lib/db/schema");
    const db = getDb();
    const now = Date.now();

    const acc = ulid();
    await db.insert(accounts).values({ id: acc, email: "c@t.dev", ghLogin: "cron", ghTokenEncrypted: null, createdAt: now });
    const repo = ulid();
    await db.insert(repos).values({
      id: repo,
      ownerAccountId: acc,
      ghOwner: "acme",
      ghName: "cron-app",
      defaultBranch: "main",
      installedAt: now,
      plan: "free",
      status: "active",
    });
    await db.insert(configs).values({ id: ulid(), repoId: repo, threshold: 0.7, webhookSecretEncrypted: null, installId: null });
    const staleScan = ulid();
    await db.insert(scans).values({
      id: staleScan,
      repoId: repo,
      startedAt: now - 25 * 60 * 60_000, // running > 5 min ⇒ reaped; also > daily interval ⇒ repo due
      status: "running",
      symbolsCount: 0,
      claimsCount: 0,
      statsJson: "{}",
    });

    const { POST } = await import("@/app/api/cron/tick/route");
    const frozen = now + 1000;
    // freeze Date.now for the tick
    const realNow = Date.now;
    Date.now = () => frozen;
    try {
      const res = await POST(bearer("routes-test-cron-secret-value"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; reaped: number; enqueued: number };
      expect(body.ok).toBe(true);
      expect(body.reaped).toBe(1);
      expect(body.enqueued).toBe(1); // repo due (last scan stale, none queued)
    } finally {
      Date.now = realNow;
    }
    const reapplied = (await db.select().from(scans).where(eq(scans.id, staleScan)))[0];
    expect(reapplied?.status).toBe("failed");
    // the enqueued scan exists as queued
    const queued = (await db.select().from(scans)).filter((s) => s.status === "queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.repoId).toBe(repo);
  });

  it("no duplicate enqueue while a queued scan is pending", async () => {
    const { enqueueScanIfDue } = await import("@/lib/cron/scheduler");
    const { getDb } = await import("@/lib/db/client");
    const { repos, scans } = await import("@/lib/db/schema");
    const db = getDb();
    const repoRow = (await db.select().from(repos))[0];
    const first = await enqueueScanIfDue(repoRow as never, Date.now() + 60_000);
    expect(first).toBe(false); // queued scan from the previous test is pending
    const queued = (await db.select().from(scans)).filter((s) => s.status === "queued");
    expect(queued).toHaveLength(1);
  });
});

describe("POST /api/scan/run (docs/api.md §3)", () => {
  it("401 envelope without a bearer", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-scanrun");
    const { POST } = await import("@/app/api/scan/run/route");
    const res = await POST(new NextRequest("http://localhost/api/scan/run", { method: "POST", body: JSON.stringify({ scanId: "x" }) }));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unauthorized");
  });

  it("non-JSON body ⇒ invalid_input envelope (unknown-field JSON is drain mode)", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-scanrun2");
    const { POST } = await import("@/app/api/scan/run/route");
    const req = new NextRequest("http://localhost/api/scan/run", {
      method: "POST",
      headers: { authorization: "Bearer routes-test-cron-secret-value" },
      body: "not json at all",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_input");
  });

  it("unknown scanId ⇒ not_found envelope", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("routes-scanrun3");
    const { POST } = await import("@/app/api/scan/run/route");
    const req = new NextRequest("http://localhost/api/scan/run", {
      method: "POST",
      headers: { authorization: "Bearer routes-test-cron-secret-value" },
      body: JSON.stringify({ scanId: "01NOPE00000000000000000000" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });
});

import { eq } from "drizzle-orm";
