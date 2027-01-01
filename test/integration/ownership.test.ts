import { describe, it, expect, beforeAll } from "vitest";

/**
 * IDOR / ownership scoping (docs/security.md §7, release-plan v0.5):
 * workspace A cannot touch workspace B's repos, scans, or drifts through any
 * query/action path — enforced by construction (owner-scoped joins), tested
 * here through the exact functions the pages and server actions call.
 */
beforeAll(async () => {
  process.env.SESSION_SECRET = "ownership-test-session-secret-32b";
});

const seed = async () => {
  const { initTestDb } = await import("../helpers/db");
  await initTestDb("ownership");
  const { getDb } = await import("@/lib/db/client");
  const db = getDb();
  const { accounts, repos, scans, drifts, configs } = await import("@/lib/db/schema");
  const { ulid } = await import("ulid");

  const now = Date.now();
  const accA = ulid();
  const accB = ulid();
  await db.insert(accounts).values([
    { id: accA, email: "a@test.dev", ghLogin: "alice", ghTokenEncrypted: null, createdAt: now },
    { id: accB, email: "b@test.dev", ghLogin: "bob", ghTokenEncrypted: null, createdAt: now },
  ]);
  const repoA = ulid();
  const repoB = ulid();
  await db.insert(repos).values([
    { id: repoA, ownerAccountId: accA, ghOwner: "acme", ghName: "widget-a", defaultBranch: "main", installedAt: now, plan: "free", status: "active" },
    { id: repoB, ownerAccountId: accB, ghOwner: "acme", ghName: "widget-b", defaultBranch: "main", installedAt: now, plan: "free", status: "active" },
  ]);
  await db.insert(configs).values([
    { id: ulid(), repoId: repoA, threshold: 0.7, webhookSecretEncrypted: null, installId: null },
    { id: ulid(), repoId: repoB, threshold: 0.7, webhookSecretEncrypted: null, installId: null },
  ]);
  const scanA = ulid();
  const scanB = ulid();
  await db.insert(scans).values([
    { id: scanA, repoId: repoA, startedAt: now, status: "finished", symbolsCount: 3, claimsCount: 2, statsJson: "{}" },
    { id: scanB, repoId: repoB, startedAt: now, status: "finished", symbolsCount: 1, claimsCount: 1, statsJson: "{}" },
  ]);
  const driftA = ulid();
  const _driftB = ulid();
  await db.insert(drifts).values([
    { id: driftA, scanId: scanA, docPath: "README.md", docLine: 1, codePath: null, codeLine: null, category: "env", claim: "claim A", codeReality: "reality", confidence: 0.9, proposedFix: "fix", prUrl: null, prNumber: null, status: "open", createdAt: now },
    { id: _driftB, scanId: scanB, docPath: "README.md", docLine: 1, codePath: null, codeLine: null, category: "env", claim: "claim B", codeReality: "reality", confidence: 0.9, proposedFix: "fix", prUrl: null, prNumber: null, status: "open", createdAt: now },
  ]);
  return { accA, accB, repoA, repoB, scanA, scanB, driftA, driftB: _driftB };
};

describe("ownership scoping (docs/security.md §7)", () => {
  it("repo fetch scoped by owner — foreign repo id is unreachable", async () => {
    const { repoA, repoB, accA } = await seed();
    const { getRepoForOwner } = await import("@/lib/db/repo");
    expect(await getRepoForOwner(accA, repoA)).not.toBeNull();
    expect(await getRepoForOwner(accA, repoB)).toBeNull();
  });

  it("scan history scoped through the repo join — foreign scans invisible", async () => {
    const { accA, repoA, repoB, scanA, scanB } = await seed();
    const { listScansForOwner, getScanForOwner } = await import("@/lib/db/repo");
    const history = await listScansForOwner(accA, repoA);
    expect(history).toHaveLength(1);
    expect(history[0]?.id).toBe(scanA);
    // foreign repo id through the scan list
    expect(await listScansForOwner(accA, repoB)).toHaveLength(0);
    // direct scan id from another repo unreachable
    expect(await getScanForOwner(accA, repoA, scanB)).toBeNull();
    expect(await getScanForOwner(accA, repoA, scanA)).not.toBeNull();
  });

  it("drifts of a foreign scan unreachable by construction (scan→repo join)", async () => {
    const { accA, repoA, repoB, scanA, scanB, driftA } = await seed();
    const { listDriftsForOwner } = await import("@/lib/db/repo");
    expect((await listDriftsForOwner(accA, repoA, scanA)).map((d) => d.id)).toEqual([driftA]);
    expect(await listDriftsForOwner(accA, repoA, scanB)).toHaveLength(0);
    expect(await listDriftsForOwner(accA, repoB, scanB)).toHaveLength(0);
  });

  it("dismissDrift foreign id is a no-op returning false", async () => {
    const { accA, driftA, driftB } = await seed();
    const { dismissDriftForOwner, getDriftForOwner } = await import("@/lib/db/repo");
    expect(await dismissDriftForOwner(accA, driftB)).toBe(false);
    expect(await dismissDriftForOwner(accA, driftA)).toBe(true);
    const dismissed = await getDriftForOwner(accA, driftA);
    expect(dismissed?.status).toBe("dismissed");
  });

  it("setThreshold foreign repo id is a no-op returning false", async () => {
    const { accA, repoB, repoA } = await seed();
    const { setThresholdForOwner, getConfigForRepo } = await import("@/lib/db/repo");
    expect(await setThresholdForOwner(accA, repoB, 0.5)).toBe(false);
    expect(await setThresholdForOwner(accA, repoA, 0.5)).toBe(true);
    expect((await getConfigForRepo(repoA))?.threshold).toBe(0.5);
    expect((await getConfigForRepo(repoB))?.threshold).toBe(0.7); // untouched
  });

  it("duplicate repo insert for the same (owner, gh_owner, gh_name) violates UNIQUE", async () => {
    const { accA } = await seed();
    const { insertRepo } = await import("@/lib/db/repo");
    let violated = false;
    try {
      await insertRepo({ ownerAccountId: accA, ghOwner: "acme", ghName: "widget-a", defaultBranch: "main", now: Date.now() });
    } catch (e) {
      const text = [e instanceof Error ? e.message : "", e instanceof Error && e.cause instanceof Error ? e.cause.message : ""].join(" ");
      violated = /UNIQUE/i.test(text);
    }
    expect(violated).toBe(true);
  });
});
