import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";

/**
 * Scan drain (production fixer round): "Scan now" drains synchronously in the
 * server action with a 55s budget, and the scan-heartbeat workflow drains
 * queued scans via POST /api/scan/run {}. Covers: drain endpoint auth (401/200),
 * queued→running→done under the deadline, partial persistence on deadline hit,
 * and the dashboard data reflecting a completed scan after the action returns.
 */
process.env.SESSION_SECRET = "drain-test-session-secret-drain-test-32b";
process.env.CRON_SECRET = "drain-test-cron-secret-value";
process.env.DATABASE_URL = "file:/tmp/docudrift-drain-test.db";

const llmFixtureText = JSON.parse(
  readFileSync(new URL("../fixtures/llm/diff-response.json", import.meta.url), "utf8"),
) as string;

const fixtureDir = join(import.meta.dirname, "../fixtures/repos/drift-app");
const ARCHIVE_ROOT = "acme-drift-app-abc123def";

function buildGzipTar(): Uint8Array {
  const blocks: Buffer[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(fixtureDir, rel)).sort()) {
      const sub = rel ? `${rel}/${name}` : name;
      const st = statSync(join(fixtureDir, sub));
      if (st.isDirectory()) walk(sub);
      else {
        const data = readFileSync(join(fixtureDir, sub));
        const path = `${ARCHIVE_ROOT}/${sub}`;
        const header = Buffer.alloc(512, 0);
        Buffer.from(path, "utf8").copy(header, 0, 0, Math.min(100, path.length));
        header.write(data.byteLength.toString(8).padStart(11, "0") + " ", 124, 12, "utf8");
        header.write("        ", 148, 8, "utf8");
        header.write("0", 156, 1, "utf8");
        let sum = 0;
        for (const b of header) sum += b;
        header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
        blocks.push(header, data);
        const pad = (512 - (data.byteLength % 512)) % 512;
        if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
      }
    }
  };
  walk("");
  blocks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}

const GZ = buildGzipTar();
const readmeBase64 = () => Buffer.from(readFileSync(join(fixtureDir, "README.md"))).toString("base64");

function mockGithubFetch(): typeof fetch {
  return (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const rest = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    if (url.pathname.includes("/tarball/")) {
      return new Response(GZ as unknown as BodyInit, { status: 200, headers: { "content-type": "application/x-gzip" } });
    }
    if (method === "GET" && rest === "/git/ref/heads/main") {
      return Response.json({ ref: "refs/heads/main", object: { sha: "base", type: "commit" } }, { status: 200 });
    }
    if (method === "POST" && rest === "/git/refs") return Response.json({ ref: body?.ref }, { status: 201 });
    if (method === "GET" && rest.startsWith("/contents/")) {
      return Response.json(
        { name: "README.md", path: "README.md", sha: "filesha", content: readmeBase64(), encoding: "base64" },
        { status: 200 },
      );
    }
    if (method === "PUT" && rest.startsWith("/contents/")) return Response.json({ commit: { sha: "c1" } }, { status: 200 });
    if (method === "GET" && rest === "/pulls") return Response.json([], { status: 200 });
    if (method === "POST" && rest === "/pulls") {
      return Response.json({ number: 9, html_url: "https://github.com/acme/drift-app/pull/9" }, { status: 201 });
    }
    if (method === "POST" && rest === "/labels") return Response.json({ name: body?.name }, { status: 201 });
    if (method === "POST" && rest.startsWith("/issues/")) return Response.json({ ok: true }, { status: 200 });
    return Response.json({ message: "unmocked" }, { status: 404 });
  }) as typeof fetch;
}

const llmDeps = () => ({
  llm: {
    baseUrl: "https://mock-llm.local",
    apiKey: "mock",
    model: "mock-model",
    fetchImpl: (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: llmFixtureText } }] }), { status: 200 })) as typeof fetch,
  },
});

const seed = async (name: string) => {
  const { initTestDb } = await import("../helpers/db");
  await initTestDb(name);
  const { getDb } = await import("@/lib/db/client");
  const { accounts, repos, configs, scans } = await import("@/lib/db/schema");
  const { encryptToken } = await import("@/lib/security/session");
  const db = getDb();
  const now = Date.now();
  const acc = ulid();
  const repo = ulid();
  await db.insert(accounts).values({
    id: acc,
    email: `drain-${name}@test.dev`,
    ghLogin: "drain",
    ghTokenEncrypted: encryptToken(`github_pat_${"drain-test-token-000000000000"}`),
    createdAt: now,
  });
  await db.insert(repos).values({
    id: repo,
    ownerAccountId: acc,
    ghOwner: "acme",
    ghName: "drift-app",
    defaultBranch: "main",
    installedAt: now,
    plan: "free",
    status: "active",
  });
  await db.insert(configs).values({ id: ulid(), repoId: repo, threshold: 0.7, webhookSecretEncrypted: null, installId: null });
  return { acc, repo, db, tables: { accounts, repos, configs, scans } };
};

const insertQueuedScan = async (repoId: string) => {
  const { getDb } = await import("@/lib/db/client");
  const { scans } = await import("@/lib/db/schema");
  const db = getDb();
  const scan = ulid();
  await db.insert(scans).values({ id: scan, repoId, startedAt: Date.now(), status: "queued", symbolsCount: 0, claimsCount: 0, statsJson: "{}" });
  return scan;
};

describe("synchronous drain (Scan now, 55s budget)", () => {
  it("queued → running → done within the deadline: full pipeline on the fixture", async () => {
    const { repo } = await seed("drain-full");
    const scan = await insertQueuedScan(repo);
    const { drainScanNow } = await import("@/lib/scan/drain");
    const { getDb } = await import("@/lib/db/client");
    const { scans } = await import("@/lib/db/schema");
    const { eq } = await import("drizzle-orm");

    const outcome = await drainScanNow(scan, 55_000, { fetchImpl: mockGithubFetch(), ...llmDeps() });

    expect(outcome.status).toBe("finished");
    expect(outcome.symbolsCount).toBeGreaterThan(5);
    expect(outcome.claimsCount).toBeGreaterThan(5);
    expect(outcome.driftsCount).toBeGreaterThan(0);
    expect(outcome.prsOpened).toBe(1);
    expect(outcome.stats.partial).toBeFalsy(); // completed within budget

    const row = (await getDb().select().from(scans).where(eq(scans.id, scan)))[0];
    expect(row?.status).toBe("finished"); // queued → running → done
    expect(row?.finishedAt).not.toBeNull();
    expect(row?.symbolsCount).toBe(outcome.symbolsCount);
    expect(row?.claimsCount).toBe(outcome.claimsCount);
  }, 30_000);

  it("deadline hit ⇒ partial persistence: finished with stats.partial=true, no crash", async () => {
    const { repo } = await seed("drain-partial");
    const scan = await insertQueuedScan(repo);
    const { drainScanNow } = await import("@/lib/scan/drain");
    const { getDb } = await import("@/lib/db/client");
    const { scans } = await import("@/lib/db/schema");
    const { eq } = await import("drizzle-orm");

    // Zero budget: the deadline is already hit when extraction starts — the
    // scan persists partial state and finishes instead of hanging.
    const outcome = await drainScanNow(scan, 0, { fetchImpl: mockGithubFetch(), ...llmDeps() });

    expect(outcome.status).toBe("finished");
    expect(outcome.stats.partial).toBe(true);
    expect(outcome.driftsCount).toBe(0);
    const row = (await getDb().select().from(scans).where(eq(scans.id, scan)))[0];
    expect(row?.status).toBe("finished");
    expect(row?.finishedAt).not.toBeNull();
  });

  it("dashboard data reflects the completed scan after the action returns", async () => {
    const { acc, repo } = await seed("drain-dashboard");
    const scan = await insertQueuedScan(repo);
    const { drainScanNow } = await import("@/lib/scan/drain");
    const { listReposForOwner } = await import("@/lib/db/repo");

    await drainScanNow(scan, 55_000, { fetchImpl: mockGithubFetch(), ...llmDeps() });

    // Exactly what /dashboard renders after the action's revalidatePath:
    const rows = await listReposForOwner(acc);
    const row = rows.find((r) => r.id === repo);
    expect(row).toBeDefined();
    expect(row?.lastScan?.status).toBe("finished"); // no longer "queued"
    const { listDriftsForScan } = await import("@/lib/db/repo");
    const drifts = await listDriftsForScan(scan);
    expect(drifts.length).toBeGreaterThan(0);
    // openDrifts badge = drifts still open (below threshold or un-PR'd)
    expect(row?.openDrifts).toBe(drifts.filter((d) => d.status === "open").length);
  }, 30_000);
});

describe("drain mode on POST /api/scan/run (heartbeat)", () => {
  it("401 envelope without the bearer", async () => {
    await seed("drain-route-auth");
    const { POST } = await import("@/app/api/scan/run/route");
    const res = await POST(new NextRequest("http://localhost/api/scan/run", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unauthorized");
  });

  it("empty body + bearer ⇒ 200 drain response (scans reach terminal state)", async () => {
    const { repo } = await seed("drain-route");
    await insertQueuedScan(repo);
    const { POST } = await import("@/app/api/scan/run/route");
    const req = new NextRequest("http://localhost/api/scan/run", {
      method: "POST",
      headers: { authorization: "Bearer drain-test-cron-secret-value", "content-type": "application/json" },
      body: "{}",
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; drained: number; results: Array<{ status: string }> };
    expect(body.ok).toBe(true);
    expect(body.drained).toBe(1);
    // The route path uses the account's stored token; here it is synthetic so
    // the pipeline fails fast at the tarball fetch — still a terminal state,
    // which is what matters for the heartbeat (200 + drained). The full
    // happy path is covered by drainScanNow tests above.
    expect(["finished", "failed"]).toContain(body.results[0]?.status);
  }, 30_000);

  it("drainQueuedScans skips repos with a running scan and drains the rest", async () => {
    const { repo } = await seed("drain-skip");
    const { getDb } = await import("@/lib/db/client");
    const { scans } = await import("@/lib/db/schema");
    const db = getDb();
    const runningScan = ulid();
    await db.insert(scans).values({ id: runningScan, repoId: repo, startedAt: Date.now(), status: "running", symbolsCount: 0, claimsCount: 0, statsJson: "{}" });
    const queuedScan = await insertQueuedScan(repo);

    const { drainQueuedScans } = await import("@/lib/scan/drain");
    const result = await drainQueuedScans({ budgetMs: 55_000, maxScans: 3, deps: { fetchImpl: mockGithubFetch(), ...llmDeps() } });

    expect(result.drained).toBe(0); // the only queued scan's repo has a running scan
    expect(result.skippedQueued).toBe(1);
    const row = (await db.select().from(scans).where(eq(scans.id, queuedScan)))[0];
    expect(row?.status).toBe("queued"); // untouched
  }, 30_000);
});
