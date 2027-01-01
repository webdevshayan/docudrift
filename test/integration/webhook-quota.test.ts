import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "node:crypto";
import { ulid } from "ulid";

/**
 * Webhook quota enforcement (docs/security.md §6): signed push deliveries
 * CONSUME the 10/day/repo scan quota (a peek-only check never increments the
 * counter — pushes could enqueue unlimited scans past the cap), and the burst
 * brake limits verified deliveries to 60/min per source IP.
 */
process.env.SESSION_SECRET = "wh-quota-test-session-secret-32b!";
process.env.DATABASE_URL = "file:/tmp/docudrift-wh-quota.db";
process.env.WEBHOOK_SECRET = "wh-quota-test-webhook-secret-32b!!";

const SECRET = process.env.WEBHOOK_SECRET;

function pushRequest(repoFullName: string, ip: string, tsOffsetMs = -60_000): NextRequest {
  const payload = {
    repository: { full_name: repoFullName },
    head_commit: { timestamp: new Date(Date.now() + tsOffsetMs).toISOString() },
  };
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", SECRET).update(raw, "utf8").digest("hex");
  return new NextRequest("http://localhost/api/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": sig,
      "x-github-event": "push",
      "x-github-delivery": `d-${Math.random().toString(36).slice(2)}`,
      "x-forwarded-for": ip,
    },
    body: raw,
  });
}

let repoId = "";

async function seed(): Promise<void> {
  const { initTestDb } = await import("../helpers/db");
  await initTestDb("wh-quota");
  const { getDb } = await import("@/lib/db/client");
  const { accounts, repos, configs } = await import("@/lib/db/schema");
  const db = getDb();
  const now = Date.now();
  const acc = ulid();
  repoId = ulid();
  await db.insert(accounts).values({ id: acc, email: "wh@test.dev", ghLogin: "wh", ghTokenEncrypted: null, createdAt: now });
  await db.insert(repos).values({
    id: repoId,
    ownerAccountId: acc,
    ghOwner: "acme",
    ghName: "widget",
    defaultBranch: "main",
    installedAt: now,
    plan: "free",
    status: "active",
  });
  await db.insert(configs).values({ id: ulid(), repoId, threshold: 0.7, webhookSecretEncrypted: null, installId: null });
}

describe("POST /api/github/webhook — quota consumption + burst brake", () => {
  it("10 pushes enqueue 10 scans; the 11th is rate-limited (202 skipped, no scan row)", async () => {
    await seed();
    const { POST } = await import("@/app/api/github/webhook/route");
    const { getDb } = await import("@/lib/db/client");
    const { scans } = await import("@/lib/db/schema");

    for (let i = 0; i < 10; i++) {
      const res = await POST(pushRequest("acme/widget", "198.51.100.7"));
      expect(res.status).toBe(202);
      const body = (await res.json()) as { enqueued?: boolean };
      expect(body.enqueued).toBe(true);
    }
    const db = getDb();
    const queued = (await db.select().from(scans)).filter((s) => s.repoId === repoId);
    expect(queued).toHaveLength(10);

    const res11 = await POST(pushRequest("acme/widget", "198.51.100.7"));
    expect(res11.status).toBe(202);
    const body11 = (await res11.json()) as { skipped?: string };
    expect(body11.skipped).toBe("rate_limited");
    const after11 = (await db.select().from(scans)).filter((s) => s.repoId === repoId);
    expect(after11).toHaveLength(10);
  });

  it("burst brake: verified deliveries past 60/min per IP get 429", async () => {
    const { POST } = await import("@/app/api/github/webhook/route");
    let lastStatus = 0;
    for (let i = 0; i < 61; i++) {
      // scan quota is exhausted for the repo, so pushes skip — but they still
      // count against the verified-traffic burst bucket for this IP
      const res = await POST(pushRequest("acme/widget", "203.0.113.9", -60_000 - i));
      lastStatus = res.status;
      if (res.status === 429) {
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("rate_limited");
        break;
      }
    }
    expect(lastStatus).toBe(429);
  });
});
