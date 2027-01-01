import { describe, it, expect, beforeAll } from "vitest";
import { ulid } from "ulid";

/**
 * Concurrent-scan race (docs/security.md §6 in-flight guard): claimScanForRun
 * atomically flips queued→running only when no other scan of the same repo is
 * running — two drainers (user "Scan now" + heartbeat pulse) can never both
 * run the same repo. A loser exits without touching the winner's row.
 */
process.env.SESSION_SECRET = "scan-claim-test-session-secret-32b!";
process.env.DATABASE_URL = "file:/tmp/docudrift-scan-claim.db";

let accountId = "";
let repoA = "";
let repoB = "";

beforeAll(async () => {
  const { initTestDb } = await import("../helpers/db");
  await initTestDb("scan-claim");
  const { getDb } = await import("@/lib/db/client");
  const { accounts, repos } = await import("@/lib/db/schema");
  const db = getDb();
  const now = Date.now();
  accountId = ulid();
  repoA = ulid();
  repoB = ulid();
  await db.insert(accounts).values({ id: accountId, email: "claim@test.dev", ghLogin: "claim", ghTokenEncrypted: null, createdAt: now });
  await db.insert(repos).values([
    { id: repoA, ownerAccountId: accountId, ghOwner: "acme", ghName: "alpha", defaultBranch: "main", installedAt: now, plan: "free", status: "active" },
    { id: repoB, ownerAccountId: accountId, ghOwner: "acme", ghName: "beta", defaultBranch: "main", installedAt: now, plan: "free", status: "active" },
  ]);
});

/** Fresh repo per claim test — each test needs a repo with no running scans. */
async function freshRepo(name: string): Promise<string> {
  const { getDb } = await import("@/lib/db/client");
  const { repos } = await import("@/lib/db/schema");
  const id = ulid();
  await getDb().insert(repos).values({ id, ownerAccountId: accountId, ghOwner: "acme", ghName: name, defaultBranch: "main", installedAt: Date.now(), plan: "free", status: "active" });
  return id;
}

describe("claimScanForRun (atomic queued→running claim)", () => {
  it("claims a queued scan exactly once — the second claim fails", async () => {
    const { getDb } = await import("@/lib/db/client");
    const { insertScan, claimScanForRun } = await import("@/lib/db/repo");
    const repo = await freshRepo(`once-${Date.now()}`);
    const scan = await insertScan({ repoId: repo, now: Date.now(), status: "queued" });
    expect(await claimScanForRun(scan.id)).toBe(true);
    expect(await claimScanForRun(scan.id)).toBe(false); // already running
    const db = getDb();
    const rows = await db.select().from((await import("@/lib/db/schema")).scans);
    const row = rows.find((s) => s.id === scan.id);
    expect(row?.status).toBe("running");
  });

  it("claim fails while another scan of the SAME repo is running; other repos unaffected", async () => {
    const { insertScan, claimScanForRun, getScanById } = await import("@/lib/db/repo");
    const mine = await freshRepo(`block-${Date.now()}`);
    const other = await freshRepo(`other-${Date.now()}`);
    const running = await insertScan({ repoId: mine, now: Date.now(), status: "queued" });
    expect(await claimScanForRun(running.id)).toBe(true); // mine now has a running scan

    const sameRepo = await insertScan({ repoId: mine, now: Date.now(), status: "queued" });
    expect(await claimScanForRun(sameRepo.id)).toBe(false); // blocked by the running scan
    const stays = await getScanById(sameRepo.id);
    expect(stays?.status).toBe("queued");

    const otherRepo = await insertScan({ repoId: other, now: Date.now(), status: "queued" });
    expect(await claimScanForRun(otherRepo.id)).toBe(true); // other repo is independent
  });

  it("runScan on an unclaimable scan returns skippedInFlight and leaves the winner's row alone", async () => {
    const { getDb } = await import("@/lib/db/client");
    const { insertScan, claimScanForRun } = await import("@/lib/db/repo");
    const { runScan } = await import("@/lib/scan/runner");
    const { scans } = await import("@/lib/db/schema");

    const repo = await freshRepo(`race-${Date.now()}`);
    const winner = await insertScan({ repoId: repo, now: Date.now(), status: "queued" });
    expect(await claimScanForRun(winner.id)).toBe(true);
    // simulate a concurrent loser racing the winner for the same repo
    const loser = await insertScan({ repoId: repo, now: Date.now(), status: "queued" });

    const outcome = await runScan(loser.id, { skipPrs: true });
    expect(outcome.status).toBe("failed");
    expect(outcome.stats.skippedInFlight).toBe(true);
    expect(outcome.symbolsCount).toBe(0);

    const db = getDb();
    const rows = await db.select().from(scans);
    const loserRow = rows.find((s) => s.id === loser.id);
    const winnerRow = rows.find((s) => s.id === winner.id);
    expect(loserRow?.status).toBe("queued"); // untouched — no failed overwrite
    expect(winnerRow?.status).toBe("running"); // winner still owns it
  });
});
