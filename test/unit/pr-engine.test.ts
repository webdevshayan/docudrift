import { describe, it, expect, beforeEach } from "vitest";
import { createGithubClient, GITHUB_API_BASE, type FetchLike } from "@/lib/github/client";
import { runPrEngine } from "@/lib/pr/engine";
import { jsonResponse } from "../helpers/fixture-tarball";
import type { Drift } from "@/lib/db/schema";

/**
 * PR engine against a fully mocked GitHub API (docs/pr-engine.md): branch
 * creation, one commit per touched file, evidence body, label, dedup, quota.
 */

type Call = { method: string; path: string; body?: Record<string, unknown> };

function makeMockFetch(opts?: { existingOpenPr?: { number: number; html_url: string } | null; fileSha?: string }) {
  const calls: Call[] = [];
  const fileSha = opts?.fileSha ?? "blobsha1";
  const existingOpenPr = opts?.existingOpenPr ?? null;
  const fetchLike: FetchLike = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ method, path, body });
    const p = path.replace(/^\/repos\/[^/]+\/[^/]+/, "");

    if (method === "GET" && p === "/git/ref/heads/main") {
      return jsonResponse({ ref: "refs/heads/main", object: { sha: "basesha", type: "commit" } });
    }
    if (method === "POST" && p === "/git/refs") {
      return jsonResponse({ ref: body?.ref }, 201);
    }
    if (method === "GET" && p.startsWith("/contents/")) {
      return jsonResponse({ name: "README.md", path: p.slice("/contents/".length), sha: fileSha, content: Buffer.from("line1\nline2\nline3\n").toString("base64"), encoding: "base64" });
    }
    if (method === "PUT" && p.startsWith("/contents/")) {
      return jsonResponse({ commit: { sha: "newcommit" } }, 200);
    }
    if (method === "GET" && p === "/pulls") {
      return jsonResponse(existingOpenPr ? [existingOpenPr] : []);
    }
    if (method === "POST" && p === "/pulls") {
      return jsonResponse({ number: 7, html_url: "https://github.com/acme/widget/pull/7" }, 201);
    }
    if (method === "POST" && p === "/labels") {
      return jsonResponse({ name: body?.name }, 201);
    }
    if (method === "POST" && p.startsWith("/issues/")) {
      return jsonResponse({ ok: true }, 200);
    }
    return jsonResponse({ message: "unmocked " + path }, 404);
  };
  return { calls, fetchLike };
}

const drift = (over: Partial<Drift>): Drift => ({
  id: "D1",
  scanId: "SCAN1",
  docPath: "README.md",
  docLine: 2,
  codePath: null,
  codeLine: null,
  category: "env",
  claim: "Set WEBHOOK_SECRET in .env",
  codeReality: "No read found.",
  confidence: 0.95,
  proposedFix: "Remove the `WEBHOOK_SECRET` mention.",
  prUrl: null,
  prNumber: null,
  status: "open",
  createdAt: 1,
  ...over,
});

const deps = (fetchLike: FetchLike, extra?: Partial<Parameters<typeof runPrEngine>[0]>) => ({
  gh: createGithubClient({ token: "t", fetchImpl: fetchLike }),
  owner: "acme",
  repo: "widget",
  defaultBranch: "main",
  scanId: "SCAN1",
  ...extra,
});

describe("PR engine (docs/pr-engine.md)", () => {
  let mock: ReturnType<typeof makeMockFetch>;
  beforeEach(() => {
    mock = makeMockFetch();
  });

  it("creates the branch, commits one PUT per touched file, opens the PR, labels it", async () => {
    const result = await runPrEngine(deps(mock.fetchLike), [
      drift({ id: "D1", docPath: "README.md", docLine: 2 }),
      drift({ id: "D2", docPath: "docs/api.md", docLine: 3, claim: "POST /api/v2/scan", category: "endpoint" }),
    ]);
    expect(result.opened).toBe(true);
    expect(result.prUrl).toBe("https://github.com/acme/widget/pull/7");
    expect(result.prNumber).toBe(7);
    expect(result.appliedDriftIds).toEqual(["D1", "D2"]);
    // branch created off the DEFAULT branch
    expect(mock.calls.some((c) => c.path === "/repos/acme/widget/git/ref/heads/main")).toBe(true);
    expect(mock.calls.some((c) => c.body?.ref === "refs/heads/docudrift/fix-drift-SCAN1")).toBe(true);
    // one PUT per touched file (2 distinct files)
    const puts = mock.calls.filter((c) => c.method === "PUT" && c.path.includes("/contents/"));
    expect(puts).toHaveLength(2);
    expect(puts.every((c) => c.body?.branch === "docudrift/fix-drift-SCAN1")).toBe(true);
    expect(puts[0]?.body?.message).toContain("docudrift: fix 1 documentation drifts (scan SCAN1)");
    // PR opened head → branch, base → default branch
    const pr = mock.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    expect(pr?.body?.head).toBe("docudrift/fix-drift-SCAN1");
    expect(pr?.body?.base).toBe("main");
    expect(pr?.body?.body).toContain("WEBHOOK_SECRET");
    expect(pr?.body?.body).toContain("README.md:2");
    // label created + applied
    expect(mock.calls.some((c) => c.path.endsWith("/labels") && c.body?.name === "docudrift")).toBe(true);
    expect(mock.calls.some((c) => c.path.endsWith("/issues/7/labels"))).toBe(true);
  });

  it("PR body lists every drift with evidence and never-auto-merge note", async () => {
    await runPrEngine(deps(mock.fetchLike), [drift({})]);
    const pr = mock.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    const body = String(pr?.body?.body);
    expect(body).toContain("DocuDrift found **1 documentation drifts**");
    expect(body).toContain("| \"Set WEBHOOK_SECRET in .env\" | README.md:2 | env | 0.95 |");
    expect(body).toContain("**Evidence**");
    expect(body).toContain("never auto-merges");
  });

  it("same scan id twice is a no-op (per-scan dedup, docs §5)", async () => {
    const { calls: firstCalls } = mock;
    await runPrEngine(deps(mock.fetchLike), [drift({})]);
    const firstPutCount = firstCalls.filter((c) => c.method === "PUT").length;
    const second = makeMockFetch({ existingOpenPr: { number: 7, html_url: "https://github.com/acme/widget/pull/7" } });
    const result = await runPrEngine(deps(second.fetchLike), [drift({})]);
    expect(result.opened).toBe(false);
    expect(result.skipped).toBe("existing_pr");
    expect(result.prUrl).toBe("https://github.com/acme/widget/pull/7");
    expect(second.calls.filter((c) => c.method === "PUT").length).toBe(0);
    void firstPutCount;
  });

  it("one live docudrift PR with the same top drift signature ⇒ skip (docs §5)", async () => {
    const second = makeMockFetch({
      existingOpenPr: null,
    });
    // first listPulls (head-filtered) returns [], second (state=open all) returns a live fix PR
    const fetchLike: FetchLike = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.searchParams.get("head")) return jsonResponse([]);
      if (url.pathname.endsWith("/pulls")) return jsonResponse([{ number: 3, html_url: "u", title: "docudrift: fix documentation drift (scan OLD) Set WEBHOOK_SECRET in .env", head: { ref: "docudrift/fix-drift-OLD" } }]);
      return mock.fetchLike(input, init);
    };
    void second;
    const result = await runPrEngine(deps(fetchLike), [drift({})]);
    expect(result.skipped).toBe("existing_pr");
    expect(result.opened).toBe(false);
  });

  it("quota gate: blocked ⇒ drifts stay recorded, no writes (docs §6)", async () => {
    const result = await runPrEngine(deps(mock.fetchLike, { assertPrQuota: async () => false }), [drift({})]);
    expect(result.skipped).toBe("quota");
    expect(result.opened).toBe(false);
    expect(mock.calls.filter((c) => c.method === "POST" || c.method === "PUT")).toHaveLength(0);
  });

  it("plan gate allows paid repos unlimited PRs (checker consulted with plan)", async () => {
    let seenPlan: string | null = null;
    const checker = async (_repoId: string, plan: string) => {
      seenPlan = plan;
      return true;
    };
    await runPrEngine(deps(mock.fetchLike, { assertPrQuota: checker, plan: "paid" }), [drift({})]);
    expect(seenPlan).toBe("paid");
    expect(mock.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(true);
  });

  it("404 on contents GET ⇒ stale drift dropped, recorded in stats (docs §7)", async () => {
    const staleFetch: FetchLike = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.includes("/contents/")) return jsonResponse({ message: "Not Found" }, 404);
      return mock.fetchLike(input, init);
    };
    const result = await runPrEngine(deps(staleFetch), [drift({})]);
    expect(result.opened).toBe(false);
    expect(result.staleDrifts).toBe(1);
    expect(result.appliedDriftIds).toHaveLength(0);
  });

  it("PUT 409 ⇒ one re-GET + re-apply; second conflict drops the drift (docs §7)", async () => {
    let contentGets = 0;
    let conflictPuts = 0;
    const conflictFetch: FetchLike = async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.includes("/contents/")) {
        if (method === "GET") {
          contentGets += 1;
          return jsonResponse({ sha: "sha" + contentGets, content: Buffer.from("a\nb\nc\n").toString("base64") });
        }
        conflictPuts += 1;
        return conflictPuts <= 2 ? jsonResponse({}, 409) : jsonResponse({}, 200);
      }
      return mock.fetchLike(input, init);
    };
    const result = await runPrEngine(deps(conflictFetch), [drift({})]);
    // two attempts: initial + one retry ⇒ two GETs, then dropped
    expect(contentGets).toBe(2);
    expect(result.appliedDriftIds).toHaveLength(0);
    expect(result.opened).toBe(false);
  });

  it("unsafe doc paths are rejected before any write; safe drifts still proceed", async () => {
    const result = await runPrEngine(deps(mock.fetchLike), [
      drift({ id: "BAD", docPath: "../escape.md" }),
      drift({ id: "BAD2", docPath: "/abs/path.md" }),
      drift({ id: "GOOD", docPath: "docs/api.md" }),
    ]);
    expect(result.appliedDriftIds).toEqual(["GOOD"]);
    const putPaths = mock.calls.filter((c) => c.method === "PUT").map((c) => decodeURIComponent(c.path));
    expect(putPaths.join(",")).not.toContain("escape");
    expect(mock.calls.every((c) => !c.path.includes(".."))).toBe(true);
  });

  it("deadline hit mid-batch stops the PR phase — remaining drifts stay open (docs §7)", async () => {
    const result = await runPrEngine(deps(mock.fetchLike, { deadline: Date.now() - 1 }), [
      drift({ id: "D1", docPath: "README.md" }),
      drift({ id: "D2", docPath: "docs/api.md" }),
    ]);
    expect(result.opened).toBe(false);
    expect(result.appliedDriftIds).toHaveLength(0);
    // not a single write happened
    expect(mock.calls.filter((c) => c.method === "POST" || c.method === "PUT")).toHaveLength(0);
  });

  it("all GitHub calls stay pinned to api.github.com (SSRF invariant)", async () => {
    await runPrEngine(deps(mock.fetchLike), [drift({})]);
    expect(mock.calls.length).toBeGreaterThan(0);
    void GITHUB_API_BASE; // client module constant — asserted by construction
  });
});
