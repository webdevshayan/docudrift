import "server-only";
import type { GithubClient } from "@/lib/github/client";
import { GithubApiError } from "@/lib/github/client";
import type { Drift } from "@/lib/db/schema";
import { sanitizeDocPath, sanitizeMarkdown, allowOwnerMentions } from "./sanitize";

/**
 * PR engine (docs/pr-engine.md): branch → commit doc fixes via Contents API →
 * open PR with evidence body → label docudrift → persist PR links.
 * Invariants: NEVER auto-merge; docs only; user token; one PR per scan;
 * ≤20 files per batch; 5 PRs/repo/mo free via assertPrQuota.
 */

export const PR_LABEL = "docudrift";
export const PR_LABEL_COLOR = "5319e7";
export const MAX_FILES_PER_BATCH = 20;
export const FREE_PR_LIMIT_PER_MONTH = 5;

export type PrQuotaChecker = (repoId: string, plan: string) => Promise<boolean>;

export type PrEngineDeps = {
  gh: GithubClient;
  owner: string;
  repo: string;
  defaultBranch: string;
  scanId: string;
  /** Injected quota gate (rate_limits-backed); default: always allowed. */
  assertPrQuota?: PrQuotaChecker;
  plan?: string;
  /**
   * Wall-clock deadline (epoch ms) for the whole PR phase — checked before
   * each file commit so a large batch cannot hold the request past the
   * function cap; drifts without a PR keep status='open' (docs/pr-engine.md §7).
   */
  deadline?: number;
  now?: () => number;
};

export type PrEngineResult = {
  prUrl: string | null;
  prNumber: number | null;
  opened: boolean;
  skipped: "existing_pr" | "quota" | null;
  appliedDriftIds: string[];
  staleDrifts: number;
  filesCommitted: string[];
};

/**
 * Plan gate (docs/pr-engine.md §6): free tier 5 PRs/repo/mo via rate_limits
 * table (key pr:{repo_id}); paid unlimited. Single gate point so the billing
 * surface can change without touching flow code.
 */
export function makeQuotaChecker(
  consumeRate: (repoId: string, now: number) => Promise<boolean>,
): PrQuotaChecker {
  return async (repoId, plan) => {
    if (plan === "paid") return true;
    return consumeRate(repoId, Date.now());
  };
}

export async function runPrEngine(deps: PrEngineDeps, drifts: Drift[]): Promise<PrEngineResult> {
  const { gh, owner, repo, defaultBranch, scanId } = deps;
  const result: PrEngineResult = {
    prUrl: null,
    prNumber: null,
    opened: false,
    skipped: null,
    appliedDriftIds: [],
    staleDrifts: 0,
    filesCommitted: [],
  };

  if (drifts.length === 0) return result;

  // Dedup guard 1: refuse to run twice for the same scan id (docs §5).
  const headBranch = `docudrift/fix-drift-${scanId}`;
  const existing = await gh.listPulls(owner, repo, { head: `${owner}:${headBranch}`, state: "open" });
  const existingOpen = existing[0];
  if (existingOpen) {
    result.prUrl = existingOpen.html_url;
    result.prNumber = existingOpen.number;
    result.skipped = "existing_pr";
    return result;
  }

  // Plan gate: 5 PRs/repo/mo free, paid unlimited (docs §6). Blocked drifts
  // stay recorded with status 'open' — dashboard shows the paywall state.
  if (deps.assertPrQuota) {
    const allowed = await deps.assertPrQuota(repo, deps.plan ?? "free");
    if (!allowed) {
      result.skipped = "quota";
      return result;
    }
  }

  // Dedup guard 3: one live fix-PR per repo at a time (docs §5) — skip when
  // an open docudrift PR exists with the same top-drift signature.
  const openDocudriftPrs = await gh.listPulls(owner, repo, { state: "open" });
  const liveFix = openDocudriftPrs.find((p) => (p.head?.ref ?? "").startsWith("docudrift/"));
  const topSignature = drifts[0]?.claim ?? "";
  if (liveFix && (liveFix.title ?? "").includes(topSignature.slice(0, 40))) {
    result.skipped = "existing_pr";
    return result;
  }

  // Path validation up front: reject unsafe paths before ANY write.
  const usable: Array<{ drift: Drift; path: string }> = [];
  for (const d of drifts) {
    const p = sanitizeDocPath(d.docPath);
    if (!p.ok) continue; // kept as status=open without PR (logged server-side)
    usable.push({ drift: d, path: p.value });
    if (new Set(usable.map((u) => u.path)).size >= MAX_FILES_PER_BATCH) break;
  }
  if (usable.length === 0) return result;

  // Deadline gate before ANY write (branch creation is the first write).
  const now = deps.now ?? (() => Date.now());
  if (deps.deadline !== undefined && now() >= deps.deadline) return result;

  // Branch creation off the default branch (docs §2), retry names on collision.
  let branch = headBranch;
  let created = false;
  for (let attempt = 1; attempt <= 3 && !created; attempt++) {
    const base = await gh.getBranchRef(owner, repo, defaultBranch);
    const sha = base.object.sha;
    const candidate = attempt === 1 ? headBranch : `${headBranch}-r${attempt}`;
    const status = await gh.createBranchRef(owner, repo, `refs/heads/${candidate}`, sha);
    if (status.status === 201) {
      branch = candidate;
      created = true;
    } else if (status.status === 422) {
      // branch exists — collision with a previous run of this scan; reuse it.
      branch = candidate;
      created = true;
    } else {
      throw new GithubApiError(status.status, "internal", `branch creation failed (${status.status})`);
    }
  }

  // Commit batch: one PUT per touched file (each is its own commit, docs §3).
  const byPath = new Map<string, Array<Drift>>();
  for (const { drift, path } of usable) {
    const list = byPath.get(path) ?? [];
    list.push(drift);
    byPath.set(path, list);
  }

  const applied: string[] = [];
  const committedPaths: string[] = [];
  let stale = 0;
  for (const [path, pathDrifts] of byPath) {
    if (deps.deadline !== undefined && now() >= deps.deadline) break; // remaining drifts stay open
    const appliedForFile = await commitFileFixes(gh, owner, repo, path, branch, scanId, pathDrifts, deps.deadline, now);
    applied.push(...appliedForFile.applied);
    if (appliedForFile.stale) stale += 1;
    else committedPaths.push(path);
  }
  result.appliedDriftIds = applied;
  result.staleDrifts = stale;
  result.filesCommitted = committedPaths;

  if (applied.length === 0) return result;

  // Open the PR with the evidence body (docs §4).
  const body = buildPrBody(applied.length, usable.filter((u) => applied.includes(u.drift.id)), defaultBranch);
  const pr = await gh.createPull(owner, repo, {
    title: `docudrift: fix documentation drift (scan ${scanId})`,
    head: branch,
    base: defaultBranch,
    body: allowOwnerMentions(sanitizeMarkdown(body), owner),
  });
  if (pr.status === 201 && pr.data.html_url) {
    result.prUrl = pr.data.html_url;
    result.prNumber = pr.data.number;
    result.opened = true;
    await gh.createLabel(owner, repo, { name: PR_LABEL, color: PR_LABEL_COLOR }); // 404/422 tolerated
    await gh.addLabels(owner, repo, pr.data.number, [PR_LABEL]);
  } else if (pr.status === 422) {
    // PR exists (docs §7) — record existing PR, do not retry.
    result.skipped = "existing_pr";
  }
  return result;
}

async function commitFileFixes(
  gh: GithubClient,
  owner: string,
  repo: string,
  path: string,
  branch: string,
  scanId: string,
  fileDrifts: Drift[],
  deadline?: number,
  now: () => number = () => Date.now(),
): Promise<{ applied: string[]; stale: boolean }> {
  const applied: string[] = [];
  let stale = false;
  let attempt = 0;
  for (; attempt < 2; attempt++) {
    if (deadline !== undefined && now() >= deadline) return { applied, stale };
    const get = await gh.getContents(owner, repo, path, branch);
    if (get.status === 404) {
      // doc file deleted since scan (docs §7) — drop drifts from the batch
      stale = true;
      return { applied, stale };
    }
    if (get.status !== 200 || !get.data.content) {
      return { applied, stale };
    }
    const current = Buffer.from(get.data.content, "base64").toString("utf8");
    let updated = current;
    const appliedNow: string[] = [];
    // Apply line replacements bottom-up so earlier lines keep their numbers.
    const sorted = [...fileDrifts].sort((a, b) => b.docLine - a.docLine);
    for (const d of sorted) {
      updated = applyLineFix(updated, d.docLine, d.proposedFix);
      appliedNow.push(d.id);
    }
    if (updated === current) return { applied, stale };
    if (deadline !== undefined && now() >= deadline) return { applied, stale };
    const put = await gh.putContents(owner, repo, path, {
      message: `docudrift: fix ${sorted.length} documentation drifts (scan ${scanId})`,
      content: Buffer.from(updated, "utf8").toString("base64"),
      sha: get.data.sha,
      branch,
    });
    if (put.status === 200 || put.status === 201) {
      applied.push(...appliedNow);
      return { applied, stale };
    }
    if (put.status === 409 && attempt === 0) continue; // sha moved — re-GET, re-apply once
    return { applied, stale };
  }
  return { applied, stale };
}

/**
 * v0 line-level replacement (docs/pr-engine.md §3): replace the 1-based line
 * with the fix text (multi-line allowed). Out-of-range lines are left as-is.
 */
export function applyLineFix(content: string, docLine: number, fix: string): string {
  if (!Number.isInteger(docLine) || docLine < 1) return content;
  const lines = content.split("\n");
  if (docLine > lines.length) return content;
  lines[docLine - 1] = fix.replace(/\n+$/, "");
  return lines.join("\n");
}

/** Evidence PR body (docs/pr-engine.md §4): table + evidence lines. */
export function buildPrBody(driftCount: number, drifts: Array<{ drift: Drift; path: string }>, baseBranch: string): string {
  const rows = drifts
    .map(({ drift, path }) => {
      const claim = sanitizeMarkdown(drift.claim).replace(/\|/g, "\\|").slice(0, 120);
      const doc = `${path}:${drift.docLine}`;
      return `| "${claim}" | ${doc} | ${drift.category} | ${drift.confidence.toFixed(2)} |`;
    })
    .join("\n");

  const evidence = drifts
    .map(({ drift, path }) => {
      const claim = sanitizeMarkdown(drift.claim).slice(0, 160);
      const codeRef = drift.codePath ? `, code: \`${drift.codePath}:${drift.codeLine ?? "?"}\`` : "";
      return `- ${claim} — documented in \`${path}:${drift.docLine}\`${codeRef}, confidence ${drift.confidence.toFixed(2)}.`;
    })
    .join("\n");

  return [
    `DocuDrift found **${driftCount} documentation drifts** in this scan. This PR applies the fixes.`,
    "",
    "| Drift | Doc | Category | Confidence |",
    "|---|---|---|---|",
    rows,
    "",
    "**Evidence**",
    evidence,
    "",
    `Each fix commits only doc changes against \`${baseBranch}\`. Review before merging — DocuDrift never auto-merges.`,
  ].join("\n");
}
