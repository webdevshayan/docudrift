import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ulid } from "ulid";

/**
 * Perf guard (docs/perf-seo-review.md §Performance): the mocked full scan
 * pipeline (tarball → extract → deterministic+LLM diff → PR phase) must stay
 * far under the 90s scan deadline in offline conditions, and /api/health must
 * answer in milliseconds (1 SELECT + memoized ensureDb). CI-scale budgets are
 * intentionally generous (20s / 2s) to stay flake-free; the real budgets are
 * enforced by deadline-aware code (SCAN_DEADLINE_MS=90s, drain budget 45s,
 * LLM 30s timeout, GitHub 10s/30s timeouts).
 */
process.env.SESSION_SECRET = "perf-guard-test-session-secret-32b!";
process.env.DATABASE_URL = "file:/tmp/docudrift-perf-guard.db";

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
    // LLM endpoint shares the injectable fetch — answer the fixture text.
    if (url.pathname.endsWith("/chat/completions")) {
      const llmFixtureText = JSON.parse(
        readFileSync(new URL("../fixtures/llm/diff-response.json", import.meta.url), "utf8"),
      ) as string;
      return Response.json({ choices: [{ message: { content: llmFixtureText } }] }, { status: 200 });
    }
    const rest = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    if (url.pathname.includes("/tarball/")) {
      return new Response(GZ as unknown as BodyInit, { status: 200, headers: { "content-type": "application/x-gzip" } });
    }
    if (method === "GET" && rest === "/git/ref/heads/main") {
      return Response.json({ ref: "refs/heads/main", object: { sha: "base", type: "commit" } });
    }
    if (method === "POST" && rest === "/git/refs") return Response.json({ ref: body?.ref }, { status: 201 });
    if (method === "GET" && rest.startsWith("/contents/")) {
      const p = decodeURIComponent(rest.slice("/contents/".length));
      return Response.json({ name: p.split("/").pop(), path: p, sha: "filesha", content: readmeBase64(), encoding: "base64" });
    }
    if (method === "PUT" && rest.startsWith("/contents/")) return Response.json({ commit: { sha: "c1" } }, { status: 200 });
    if (method === "GET" && rest === "/pulls") return Response.json([]);
    if (method === "POST" && rest === "/pulls") {
      return Response.json({ number: 7, html_url: "https://github.com/acme/drift-app/pull/7" }, { status: 201 });
    }
    if (method === "POST" && rest === "/labels") return Response.json({ name: body?.name }, { status: 201 });
    if (method === "POST" && rest.startsWith("/issues/")) return Response.json({ ok: true });
    return Response.json({ message: "unmocked" }, { status: 404 });
  }) as typeof fetch;
}

describe("perf guard (docs/perf-seo-review.md §Performance)", () => {
  it("full mocked scan (extract → diff → PR) completes in seconds, not the 90s budget", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("perf-guard");
    const { getDb } = await import("@/lib/db/client");
    const { accounts, repos, configs } = await import("@/lib/db/schema");
    const { encryptToken } = await import("@/lib/security/session");
    const { insertScan } = await import("@/lib/db/repo");
    const { runScan } = await import("@/lib/scan/runner");
    const db = getDb();
    const now = Date.now();
    const acc = ulid();
    const repo = ulid();
    await db.insert(accounts).values({
      id: acc, email: "perf@test.dev", ghLogin: "perf",
      ghTokenEncrypted: encryptToken(`github_pat_${"perftesttoken0000000000000000000"}`), createdAt: now,
    });
    await db.insert(repos).values({
      id: repo, ownerAccountId: acc, ghOwner: "acme", ghName: "drift-app",
      defaultBranch: "main", installedAt: now, plan: "free", status: "active",
    });
    await db.insert(configs).values({ id: ulid(), repoId: repo, threshold: 0.7, webhookSecretEncrypted: null, installId: null });
    const scan = await insertScan({ repoId: repo, now, status: "queued" });

    const t0 = Date.now();
    const outcome = await runScan(scan.id, {
      fetchImpl: mockGithubFetch(),
      // exercise the LLM pass through the same injectable fetch (mocked)
      llm: { baseUrl: "https://llm.test/api/v1", apiKey: "perf-test-key", model: "perf-test-model" },
      deadlineMs: 90_000,
    });
    const elapsed = Date.now() - t0;

    expect(outcome.status).toBe("finished");
    expect(outcome.symbolsCount).toBeGreaterThan(0);
    expect(outcome.driftsCount).toBeGreaterThan(0);
    expect(outcome.stats.llmUsed).toBe(true);
    expect(elapsed).toBeLessThan(20_000); // measured locally: well under 1s
    console.info(`[perf] full mocked scan wall-time: ${elapsed}ms (budget 90000ms)`);
  }, 30_000);

  it("/api/health answers in milliseconds (memoized ensureDb + 1 SELECT)", async () => {
    const { initTestDb } = await import("../helpers/db");
    await initTestDb("perf-guard-health");
    const { GET } = await import("@/app/api/health/route");
    const t0 = Date.now();
    const res = await GET();
    const elapsed = Date.now() - t0;
    expect(res.status).toBe(200);
    expect(elapsed).toBeLessThan(2_000);
    console.info(`[perf] /api/health wall-time: ${elapsed}ms (budget 2000ms)`);
  }, 10_000);
});
