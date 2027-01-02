import { describe, it, expect, beforeAll } from "vitest";
import type { Client } from "@libsql/client";
import { initTestDb } from "../helpers/db";
import { insertRepo, insertScan, insertDrifts, listReposForOwner, upsertAccountByEmail } from "@/lib/db/repo";

/**
 * listReposForOwner previously issued 1 + 2N queries (per-repo last-scan fetch
 * + per-repo open-drift count). These tests pin both the stats correctness and
 * the query count: the whole dashboard listing must resolve in ONE query,
 * regardless of how many repos the account has.
 */

process.env.SESSION_SECRET = "n-plus-one-test-session-secret-32b";
process.env.DATABASE_URL = "file:/tmp/docudrift-n-plus-one-irrelevant.db";

const NOW = 1_700_000_000_000;
const REPO_COUNT = 5;

/** Counts libsql round-trips made while `fn` runs (drizzle calls client.execute). */
async function countQueries<T>(client: Client, fn: () => Promise<T>): Promise<{ result: T; queryCount: number }> {
  const target = client as unknown as { execute: Client["execute"] };
  const rawExecute = target.execute;
  let queryCount = 0;
  target.execute = ((...args: Parameters<Client["execute"]>) => {
    queryCount++;
    return rawExecute.apply(client, args);
  }) as Client["execute"];
  try {
    return { result: await fn(), queryCount };
  } finally {
    target.execute = rawExecute;
  }
}

describe("listReposForOwner", () => {
  let client: Client;
  let accountId = "";
  const lastScanIdByRepo = new Map<string, string>();

  beforeAll(async () => {
    client = await initTestDb("n-plus-one");
    const account = await upsertAccountByEmail({
      email: "nplusone@example.com",
      ghLogin: "nplusone",
      ghTokenEncrypted: null,
      now: NOW,
    });
    accountId = account.id;

    for (let i = 0; i < REPO_COUNT; i++) {
      const repo = await insertRepo({
        ownerAccountId: accountId,
        ghOwner: "acme",
        ghName: `repo-${i}`,
        defaultBranch: "main",
        now: NOW + i,
      });
      const earlier = await insertScan({ repoId: repo.id, now: NOW + 1_000 + i, status: "finished" });
      const latest = await insertScan({ repoId: repo.id, now: NOW + 2_000 + i, status: "finished" });
      lastScanIdByRepo.set(repo.ghName, latest.id);
      await insertDrifts([
        { scanId: earlier.id, docPath: "README.md", docLine: 1, codePath: "src/a.ts", codeLine: 10, category: "env", claim: "c", codeReality: "r", confidence: 0.9, proposedFix: "f", prUrl: null, prNumber: null, status: "open", createdAt: NOW },
        { scanId: earlier.id, docPath: "README.md", docLine: 2, codePath: null, codeLine: null, category: "endpoint", claim: "c", codeReality: "r", confidence: 0.8, proposedFix: "f", prUrl: null, prNumber: null, status: "dismissed", createdAt: NOW },
        { scanId: latest.id, docPath: "README.md", docLine: 3, codePath: null, codeLine: null, category: "symbol", claim: "c", codeReality: "r", confidence: 0.7, proposedFix: "f", prUrl: null, prNumber: null, status: "open", createdAt: NOW },
        { scanId: latest.id, docPath: "README.md", docLine: 4, codePath: null, codeLine: null, category: "cli", claim: "c", codeReality: "r", confidence: 0.6, proposedFix: "f", prUrl: null, prNumber: null, status: "pr_created", createdAt: NOW },
      ]);
    }
    // One scanned repo owned by another account must never leak in.
    const other = await upsertAccountByEmail({ email: "other@example.com", ghLogin: "other", ghTokenEncrypted: null, now: NOW });
    const otherRepo = await insertRepo({ ownerAccountId: other.id, ghOwner: "acme", ghName: "foreign", defaultBranch: "main", now: NOW });
    const otherScan = await insertScan({ repoId: otherRepo.id, now: NOW, status: "finished" });
    await insertDrifts([{ scanId: otherScan.id, docPath: "README.md", docLine: 9, codePath: null, codeLine: null, category: "env", claim: "c", codeReality: "r", confidence: 0.5, proposedFix: "f", prUrl: null, prNumber: null, status: "open", createdAt: NOW }]);
  });

  it("resolves last scan and open-drift counts correctly", async () => {
    const repos = await listReposForOwner(accountId);
    expect(repos).toHaveLength(REPO_COUNT);
    // Newest repo first (ordered by installedAt DESC).
    expect(repos.map((r) => r.ghName)).toEqual(["repo-4", "repo-3", "repo-2", "repo-1", "repo-0"]);
    for (const repo of repos) {
      expect(repo.lastScan?.id).toBe(lastScanIdByRepo.get(repo.ghName));
      // 1 open on the earlier scan + 1 open on the latest scan.
      expect(repo.openDrifts).toBe(2);
    }
  });

  it(`uses a single query for ${REPO_COUNT} repos (no N+1 loop)`, async () => {
    const { queryCount } = await countQueries(client, () => listReposForOwner(accountId));
    expect(queryCount).toBe(1);
  });
});
