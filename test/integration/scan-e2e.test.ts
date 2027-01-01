import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ulid } from "ulid";

/**
 * End-to-end scan integration (release-plan v0.2–v0.4 acceptance): a KNOWN
 * small repo fixture (test/fixtures/repos/drift-app) with planted drifts,
 * scanned end-to-end against a real file: SQLite DB with mocked GitHub
 * (tarball/contents/refs/pulls/labels) and a mocked LLM — fully offline.
 */

process.env.SESSION_SECRET = "e2e-test-session-secret-e2e-test-32b";
process.env.DATABASE_URL = "file:/tmp/docudrift-e2e-irrelevant.db";

const llmFixtureText = JSON.parse(
  readFileSync(new URL("../fixtures/llm/diff-response.json", import.meta.url), "utf8"),
) as string;

const fixtureDir = join(import.meta.dirname, "../fixtures/repos/drift-app");
const ARCHIVE_ROOT = "acme-drift-app-abc123def";

function fixtureFiles(): Array<{ path: string; data: Buffer }> {
  const out: Array<{ path: string; data: Buffer }> = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(fixtureDir, rel)).sort()) {
      const sub = rel ? `${rel}/${name}` : name;
      const st = statSync(join(fixtureDir, sub));
      if (st.isDirectory()) walk(sub);
      else out.push({ path: `${ARCHIVE_ROOT}/${sub}`, data: readFileSync(join(fixtureDir, sub)) });
    }
  };
  walk("");
  return out;
}

function buildGzipTar(): Uint8Array {
  const blocks: Buffer[] = [];
  for (const e of fixtureFiles()) {
    const header = Buffer.alloc(512, 0);
    Buffer.from(e.path, "utf8").copy(header, 0, 0, Math.min(100, e.path.length));
    header.write(e.data.byteLength.toString(8).padStart(11, "0") + " ", 124, 12, "utf8");
    header.write("        ", 148, 8, "utf8");
    header.write("0", 156, 1, "utf8");
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
    blocks.push(header, e.data);
    const pad = (512 - (e.data.byteLength % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(gzipSync(Buffer.concat(blocks)));
}

const GZ = buildGzipTar();
const readmeBase64 = () => Buffer.from(readFileSync(join(fixtureDir, "README.md"))).toString("base64");

type Call = { method: string; path: string; body?: Record<string, unknown> };
const githubCalls: Call[] = [];

function mockGithubFetch(): typeof fetch {
  return (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    githubCalls.push({ method, path: url.pathname, body });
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
      return Response.json({
        name: p.split("/").pop(),
        path: p,
        sha: "filesha",
        content: readmeBase64(),
        encoding: "base64",
      });
    }
    if (method === "PUT" && rest.startsWith("/contents/")) {
      return Response.json({ commit: { sha: "c1" } }, { status: 200 });
    }
    if (method === "GET" && rest === "/pulls") return Response.json([]);
    if (method === "POST" && rest === "/pulls") {
      return Response.json({ number: 42, html_url: "https://github.com/acme/drift-app/pull/42" }, { status: 201 });
    }
    if (method === "POST" && rest === "/labels") return Response.json({ name: body?.name }, { status: 201 });
    if (method === "POST" && rest.startsWith("/issues/")) return Response.json({ ok: true });
    return Response.json({ message: "unmocked" }, { status: 404 });
  }) as typeof fetch;
}

const seeded = async () => {
  const { initTestDb } = await import("../helpers/db");
  await initTestDb("scan-e2e");
  const { getDb } = await import("@/lib/db/client");
  const { accounts, repos, configs, scans } = await import("@/lib/db/schema");
  const { encryptToken } = await import("@/lib/security/session");
  const db = getDb();
  const now = Date.now();
  const acc = ulid();
  const repo = ulid();
  await db.insert(accounts).values({
    id: acc,
    email: "e2e@test.dev",
    ghLogin: "e2e",
    ghTokenEncrypted: encryptToken(`github_pat_${"e2etesttoken000000000000000000"}`),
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
  const scan = ulid();
  await db.insert(scans).values({
    id: scan,
    repoId: repo,
    startedAt: now,
    status: "queued",
    symbolsCount: 0,
    claimsCount: 0,
    statsJson: "{}",
  });
  return { acc, repo, scan };
};

describe("scan pipeline end-to-end (offline, mocked GitHub + mocked LLM)", () => {
  beforeAll(async () => {
    githubCalls.length = 0;
    await import("@/lib/db/client").then(async (c) => {
      // warm the singleton after the test DB is wired (seeded() calls initTestDb)
      void c;
    });
  });

  it("runs fetch→extract→diff→persist→PR on the drift-app fixture and produces the planted drifts", async () => {
    const { scan } = await seeded();
    const { runScan } = await import("@/lib/scan/runner");

    const outcome = await runScan(scan, {
      fetchImpl: mockGithubFetch(),
      llm: {
        baseUrl: "https://mock-llm.local",
        apiKey: "mock",
        model: "mock-model",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ choices: [{ message: { content: llmFixtureText } }] }),
            { status: 200 },
          )) as typeof fetch,
      },
    });

    expect(outcome.status).toBe("finished");
    expect(outcome.symbolsCount).toBeGreaterThan(5);
    expect(outcome.claimsCount).toBeGreaterThan(5);

    // Drifts persisted — deterministic rules catch the planted drifts
    const { getDb } = await import("@/lib/db/client");
    const { drifts, scans } = await import("@/lib/db/schema");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    const rows = await db.select().from(drifts).where(eq(drifts.scanId, scan));
    const byKey = new Map(rows.map((d) => [`${d.category}:${d.docLine}`, d]));

    // rule 1: MISSING_ENV_VAR documented, never read
    const envDrift = [...byKey.values()].find((d) => d.category === "env" && d.claim.includes("MISSING_ENV_VAR"));
    expect(envDrift).toBeDefined();
    expect(envDrift?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(envDrift?.proposedFix).toContain("MISSING_ENV_VAR");
    expect(envDrift?.docPath).toBe("README.md");
    // rule 2: /api/v1/scan/list documented, no route
    const legacyEndpoint = rows.find((d) => d.category === "endpoint" && (d.claim.includes("/api/v1/scan/list") || d.claim.includes("/api/ping")));
    expect(legacyEndpoint).toBeDefined();
    // rule 6: npm run deploy — script missing
    const scriptDrift = rows.find((d) => d.category === "cli" && d.claim.includes("npm run deploy"));
    expect(scriptDrift).toBeDefined();
    expect(scriptDrift?.confidence).toBe(0.9);
    // rule 4: cleanupStaleSessions documented, missing
    const symbolDrift = rows.find((d) => d.category === "symbol" && d.claim === "cleanupStaleSessions");
    expect(symbolDrift).toBeDefined();
    expect(symbolDrift?.confidence).toBe(0.85);
    // rule 5: --dry-run flag missing
    const flagDrift = rows.find((d) => d.category === "cli" && d.claim === "--dry-run");
    expect(flagDrift).toBeDefined();
    // documented symbols that DO exist produce no drift
    expect(rows.find((d) => d.claim === "fetchUser")).toBeUndefined();
    expect(rows.find((d) => d.claim === "SESSION_SECRET")).toBeUndefined();
    // POST /api/scan/run exists with the POST method — no drift
    expect(rows.find((d) => d.category === "endpoint" && d.claim.includes("POST /api/scan/run"))).toBeUndefined();

    // no raw file content ever persisted in scan artifacts (release-plan v0.2)
    const allDriftText = JSON.stringify(rows.map((d) => [d.claim, d.codeReality, d.proposedFix]));
    expect(allDriftText).not.toContain("process.env");
    expect(allDriftText).not.toContain("sqliteTable");
    expect(allDriftText).not.toContain("program.option");

    // scan row finalized with stats
    const scanRow = (await db.select().from(scans).where(eq(scans.id, scan)))[0];
    expect(scanRow?.status).toBe("finished");
    expect(scanRow?.symbolsCount).toBe(outcome.symbolsCount);
    expect(scanRow?.claimsCount).toBe(outcome.claimsCount);
    const stats = JSON.parse(scanRow?.statsJson ?? "{}") as Record<string, unknown>;
    expect(stats.llmUsed).toBe(true);
    expect(stats.llmParseFailed).toBe(false);

    // PR opened for threshold-passing drifts
    expect(outcome.prsOpened).toBe(1);
    const prCalls = githubCalls.filter((c) => c.method === "POST" && c.path === "/repos/acme/drift-app/pulls");
    expect(prCalls).toHaveLength(1);
    const prBody = String(prCalls[0]?.body?.body);
    expect(prBody).toContain("README.md");
    expect(prBody).toContain("never auto-merges");
    // branch per scan-id naming
    expect(githubCalls.some((c) => c.body?.ref === `refs/heads/docudrift/fix-drift-${scan}`)).toBe(true);
    // drift rows flipped to pr_created
    const prCreated = rows.filter((d) => d.status === "pr_created");
    expect(prCreated.length).toBeGreaterThan(0);
    expect(prCreated.every((d) => d.prUrl === "https://github.com/acme/drift-app/pull/42")).toBe(true);
  });

  it("threshold gate: raising the config threshold to 0.95 ⇒ no PRs, drifts stay open", async () => {
    const { getDb } = await import("@/lib/db/client");
    const { scans, configs, repos } = await import("@/lib/db/schema");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    const repoRow = (await db.select().from(repos))[0];
    await db.update(configs).set({ threshold: 0.95 }).where(eq(configs.repoId, repoRow?.id ?? ""));
    const scan = ulid();
    await db.insert(scans).values({
      id: scan,
      repoId: repoRow?.id ?? "",
      startedAt: Date.now(),
      status: "queued",
      symbolsCount: 0,
      claimsCount: 0,
      statsJson: "{}",
    });
    const { runScan } = await import("@/lib/scan/runner");
    githubCalls.length = 0;
    const outcome = await runScan(scan, {
      fetchImpl: mockGithubFetch(),
      llm: {
        baseUrl: "https://mock-llm.local",
        apiKey: "mock",
        model: "mock-model",
        fetchImpl: (async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: llmFixtureText } }] }), { status: 200 })) as typeof fetch,
      },
    });
    expect(outcome.status).toBe("finished");
    expect(outcome.driftsCount).toBeGreaterThan(0);
    expect(outcome.prsOpened).toBe(0);
    expect(githubCalls.some((c) => c.path === "/repos/acme/drift-app/pulls")).toBe(false);
    const { drifts } = await import("@/lib/db/schema");
    const rows = await db.select().from(drifts).where(eq(drifts.scanId, scan));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((d) => d.status === "open")).toBe(true); // below threshold, kept visible
  });

  it("no raw file bodies ever leave the worker toward the LLM (request capture)", async () => {
    const seen: string[] = [];
    const { scan } = await seeded();
    const { runScan } = await import("@/lib/scan/runner");
    await runScan(scan, {
      fetchImpl: mockGithubFetch(),
      llm: {
        baseUrl: "https://mock-llm.local",
        apiKey: "mock",
        model: "mock-model",
        fetchImpl: (async (_input: string, init?: RequestInit) => {
          seen.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), { status: 200 });
        }) as typeof fetch,
      },
    });
    const payload = JSON.parse(seen[0] ?? "{}") as { messages?: Array<{ role?: string; content?: string }> };
    const userContent = payload.messages?.find((m) => m.role === "user")?.content ?? "";
    expect(userContent).not.toContain("import.meta");
    expect(userContent).not.toContain("export default function");
    expect(userContent.length).toBeLessThanOrEqual(60 * 1024);
  });
});
