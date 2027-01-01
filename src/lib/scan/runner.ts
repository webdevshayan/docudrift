import "server-only";
import { SCAN_DEADLINE_MS, ExtractCollector } from "@/lib/extract/caps";
import { extractSymbols, finalizeSymbols } from "@/lib/extract/symbols";
import { extractClaimsFromFiles } from "@/lib/extract/claims";
import { fetchRepoFiles } from "@/lib/github/tarball";
import { createGithubClient } from "@/lib/github/client";
import { runDiff, type DiffDeps } from "@/lib/diff/runner";
import { runPrEngine, type PrEngineResult } from "@/lib/pr/engine";
import { consumeRate } from "@/lib/security/ratelimit";
import { ensureDb, getClient } from "@/lib/db/client";
import {
  getAccount,
  getScanById,
  getScanWithRepo,
  updateScan,
  claimScanForRun,
  insertDrifts,
  getConfigForRepo,
  listDriftsForScan,
  updateDrift,
  safeParseStats,
} from "@/lib/db/repo";
import { decryptToken } from "@/lib/security/session";
import { stripSecrets } from "@/lib/security/secrets";
import { sanitizeFixForDocs } from "@/lib/pr/sanitize";
import type { Repo } from "@/lib/db/schema";

/**
 * Scan pipeline orchestrator (docs/architecture.md §5). Hard 90s deadline:
 * deadline-aware extraction proceeds with what exists and persists
 * stats_json.partial=true; never leaves a scan stuck in `running`.
 */

export type ScanDeps = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  llm?: DiffDeps["llmConfig"];
  /** Skip PR engine (extraction/diff-only dry runs, tests). */
  skipPrs?: boolean;
  /**
   * Wall-clock budget for the whole scan (docs/architecture.md §5.2). The
   * synchronous drain path passes 55s so the server action returns inside the
   * 60s function limit; the default stays at the 90s scan deadline.
   */
  deadlineMs?: number;
};

export type ScanOutcome = {
  scanId: string;
  status: "finished" | "failed";
  symbolsCount: number;
  claimsCount: number;
  driftsCount: number;
  prsOpened: number;
  stats: Record<string, unknown>;
};

/** GitHub client factory (docs/architecture.md §6.3): install_id ⇒ future App
 * token path; else the account PAT, decrypted in server memory only. */
export async function buildGithubForRepo(repo: Repo, fetchImpl?: typeof fetch) {
  const account = await getAccount(repo.ownerAccountId);
  const token = decryptToken(account?.ghTokenEncrypted);
  if (!token) throw new Error("no github credential for repo");
  return createGithubClient({ token, fetchImpl });
}

export async function runScan(scanId: string, deps?: ScanDeps): Promise<ScanOutcome> {
  await ensureDb();
  const now = deps?.now ?? (() => Date.now());
  const startedAt = now();
  const deadline = startedAt + (deps?.deadlineMs ?? SCAN_DEADLINE_MS);
  const stats: Record<string, unknown> = {};
  let deadlineHit = false;
  const outOfTime = () => {
    const hit = now() >= deadline;
    if (hit) deadlineHit = true;
    return hit;
  };

  const loaded = await getScanWithRepo(scanId);
  if (!loaded) throw new Error("scan not found");
  const { repo } = loaded;
  const scan = await getScanById(scanId);
  if (!scan) throw new Error("scan not found");

  // Atomic queued→running claim: a loser (concurrent drain of the same repo)
  // exits WITHOUT touching the row — the winner owns the status from here on.
  const claimed = await claimScanForRun(scanId);
  if (!claimed) {
    return {
      scanId,
      status: "failed",
      symbolsCount: 0,
      claimsCount: 0,
      driftsCount: 0,
      prsOpened: 0,
      stats: { skippedInFlight: true, durationMs: now() - startedAt },
    };
  }

  try {
    const collector = new ExtractCollector(deadline, now);
    const gh = await buildGithubForRepo(repo, deps?.fetchImpl);

    // Phases fetch + symbols + claims (deadline-aware, docs/architecture §5.2).
    const files = await fetchRepoFiles(gh, repo.ghOwner, repo.ghName, repo.defaultBranch);
    extractSymbols(files, collector);
    const symbols = finalizeSymbols(collector);
    extractClaimsFromFiles(files, symbols, collector);
    const claims = collector.claims;

    deadlineHit = deadlineHit || collector.outOfTime();
    stats.partial = deadlineHit;
    stats.truncatedSymbols = collector.truncatedSymbols;
    stats.truncatedClaims = collector.truncatedClaims;

    // Persist counts early — deadline-aware partial persistence.
    await updateScan(scanId, {
      symbolsCount: symbols.length,
      claimsCount: claims.length,
      statsJson: JSON.stringify(stats),
    });

    if (outOfTime()) {
      // Deadline hit before diff: persist partial state as finished.
      stats.durationMs = now() - startedAt;
      await updateScan(scanId, { status: "finished", finishedAt: now(), statsJson: JSON.stringify(stats) });
      return {
        scanId,
        status: "finished",
        symbolsCount: symbols.length,
        claimsCount: claims.length,
        driftsCount: 0,
        prsOpened: 0,
        stats,
      };
    }

    // Phase diff. Skip the LLM pass when the remaining budget cannot cover a
    // full round trip — the deterministic pass still produces honest drifts
    // and the scan finishes on time instead of being killed mid-request.
    const remainingMs = deadline - now();
    const llmConfig =
      remainingMs < 35_000 ? null : deps?.llm;
    if (remainingMs < 35_000) stats.llmSkippedForDeadline = true;
    const diff = await runDiff(symbols, claims, { llmConfig, fetchImpl: deps?.fetchImpl });
    Object.assign(stats, diff.stats);
    stats.llmModel = deps?.llm?.model ?? process.env.LLM_DIFF_MODEL ?? "meta-llama/llama-3.3-70b-instruct";

    // Persist drifts; threshold split per docs/diff-logic.md §4 — drifts below
    // threshold stay status='open' and surface as "below threshold" on the
    // dashboard; PRs are created only from >= threshold. proposedFix is
    // sanitized for doc-file commit (docs/security.md §5.2): HTML/handlers/
    // schemes/secret battery — these rows are exactly what the PR engine
    // writes into user files.
    const cfg = await getConfigForRepo(repo.id);
    const threshold = cfg?.threshold ?? 0.7;
    const below = diff.drifts.filter((d) => d.confidence < threshold);
    await insertDrifts(
      diff.drifts.map((d) => ({
        scanId,
        docPath: stripSecrets(d.doc_path ?? "").slice(0, 500),
        docLine: d.doc_line ?? 0,
        codePath: d.code_path ? stripSecrets(d.code_path).slice(0, 500) : null,
        codeLine: d.code_line ?? null,
        category: d.category,
        claim: stripSecrets(d.doc_claim).slice(0, 500),
        codeReality: stripSecrets(d.code_reality).slice(0, 500),
        confidence: d.confidence,
        proposedFix: sanitizeFixForDocs(d.proposed_fix),
        prUrl: null,
        prNumber: null,
        status: "open",
        createdAt: now(),
      })),
    );

    // Phase PRs (≤5s budget; plan-gated, deduped — docs/pr-engine.md).
    let prsOpened = 0;
    if (!deps?.skipPrs && !outOfTime() && below.length < diff.drifts.length) {
      const ghFull = await buildGithubForRepo(repo, deps?.fetchImpl);
      const prDrifts = (await listDriftsForScan(scanId)).filter(
        (d) => d.status === "open" && d.confidence >= threshold,
      );
      const prResult = await openPrsForScan(ghFull, repo, scanId, prDrifts, deadline, now);
      prsOpened = prResult.opened ? 1 : 0;
      stats.prsOpened = prsOpened;
      stats.staleDrifts = prResult.staleDrifts;
      stats.skippedExistingPR = prResult.skipped === "existing_pr";
      stats.prsSkippedQuota = prResult.skipped === "quota";
    }

    stats.belowThresholdCount = below.length;
    stats.partial = deadlineHit;
    stats.durationMs = now() - startedAt;
    await updateScan(scanId, { status: "finished", finishedAt: now(), statsJson: JSON.stringify(stats) });

    return {
      scanId,
      status: "finished",
      symbolsCount: symbols.length,
      claimsCount: claims.length,
      driftsCount: diff.drifts.length,
      prsOpened,
      stats,
    };
  } catch (e) {
    stats.error = e instanceof Error ? e.message.slice(0, 300) : "scan failed";
    stats.durationMs = now() - startedAt;
    await updateScan(scanId, { status: "failed", finishedAt: now(), statsJson: JSON.stringify(stats) });
    return {
      scanId,
      status: "failed",
      symbolsCount: 0,
      claimsCount: 0,
      driftsCount: 0,
      prsOpened: 0,
      stats,
    };
  }
}

async function openPrsForScan(
  gh: ReturnType<typeof createGithubClient>,
  repo: Repo,
  scanId: string,
  prDrifts: Awaited<ReturnType<typeof listDriftsForScan>>,
  deadline: number,
  now: () => number,
): Promise<PrEngineResult> {
  const plan = repo.plan ?? "free";

  const consume = async (repoId: string) => {
    const res = await consumeRate(getClient(), `pr:${repoId}`, Date.now(), { plan });
    return res.allowed;
  };

  const result = await runPrEngine(
    {
      gh,
      owner: repo.ghOwner,
      repo: repo.ghName,
      defaultBranch: repo.defaultBranch,
      scanId,
      plan,
      assertPrQuota: consume,
      deadline,
      now,
    },
    prDrifts,
  );

  if (result.opened && result.prUrl) {
    for (const driftId of result.appliedDriftIds) {
      await updateDrift(driftId, {
        prUrl: result.prUrl,
        prNumber: result.prNumber,
        status: "pr_created",
      });
    }
  }
  return result;
}

export { safeParseStats };
