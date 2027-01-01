import "server-only";
import { sortSymbolsForPayload } from "@/lib/extract/caps";
import { isOnlySecret, stripSecrets } from "@/lib/security/secrets";
import type { CodeSymbol, DocClaim, DriftCandidate } from "@/lib/extract/types";
import { buildPayload, buildUserMessage, SYSTEM_PROMPT, PROMPT_VERSION } from "./prompt";
import { parseLlmDiffOutput } from "./parse";
import { runDeterministicPass } from "./deterministic";
import { callLlmDiff, getLlmConfig, LlmError, type LlmConfig } from "./llm";

/**
 * Diff runner (docs/diff-logic.md): deterministic pass ALWAYS runs; the LLM
 * pass adds judgment drifts when configured and healthy. Merge: LLM wins on
 * overlap (richer prose), deterministic output is kept when the LLM omitted it.
 */

export type DiffStats = {
  promptVersion: string;
  llmUsed: boolean;
  llmParseFailed: boolean;
  llmInvalidItems: number;
  llmError: string | null;
  behaviorPending: number;
  payloadTruncated: boolean;
  payloadBytes: number;
  retryUsed: boolean;
};

export type DiffResult = {
  drifts: DriftCandidate[];
  stats: DiffStats;
};

export type DiffDeps = {
  /** Override LLM config (tests inject a mock; null disables the LLM pass). */
  llmConfig?: LlmConfig | null;
  fetchImpl?: typeof fetch;
};

export async function runDiff(symbols: CodeSymbol[], claims: DocClaim[], deps?: DiffDeps): Promise<DiffResult> {
  const sorted = sortSymbolsForPayload(symbols);
  const det = runDeterministicPass(sorted, claims);
  const drifts: DriftCandidate[] = [...det.drifts];

  const stats: DiffStats = {
    promptVersion: PROMPT_VERSION,
    llmUsed: false,
    llmParseFailed: false,
    llmInvalidItems: 0,
    llmError: null,
    behaviorPending: det.behaviorPending,
    payloadTruncated: false,
    payloadBytes: 0,
    retryUsed: false,
  };

  const baseConfig = deps?.llmConfig !== undefined ? deps.llmConfig : getLlmConfig();
  if (!baseConfig) {
    return { drifts, stats };
  }
  const config: LlmConfig = deps?.fetchImpl ? { ...baseConfig, fetchImpl: deps.fetchImpl } : baseConfig;

  // Payload: structured lists ONLY (never raw file contents) + secret strip.
  const { payload, truncated } = buildPayload(sorted, claims);
  stats.payloadTruncated = truncated;
  stats.payloadBytes = JSON.stringify(payload).length;
  const userMessage = buildUserMessage(payload);

  let llmText: string | null = null;
  stats.llmUsed = true;

  try {
    llmText = await callLlmDiff(config, SYSTEM_PROMPT, userMessage, payload.claims.length);
  } catch (e) {
    // One nudge retry allowed (docs/diff-logic.md §3.2) — only for
    // transport-level failures, not timeouts (budget).
    if (e instanceof LlmError && e.code !== "timeout") {
      stats.retryUsed = true;
      try {
        llmText = await callLlmDiff(config, SYSTEM_PROMPT, userMessage, payload.claims.length);
      } catch {
        llmText = null;
      }
    }
    if (llmText === null) {
      stats.llmError = e instanceof Error ? e.message.slice(0, 200) : "LLM call failed";
      return { drifts, stats }; // deterministic pass alone stands
    }
  }

  const parseResult = parseLlmDiffOutput(llmText);
  if (!parseResult.ok) {
    stats.llmParseFailed = true;
    return { drifts, stats };
  }
  stats.llmInvalidItems = parseResult.invalidCount;

  // Merge (docs/diff-logic.md §5): LLM drifts overlapping a deterministic
  // drift replace it (richer prose); the deterministic one is kept when the
  // LLM omitted it. Overlap = same (doc_path, doc_line), or the claim texts
  // match (the LLM restates the doc line it is judging).
  for (const llm of parseResult.drifts) {
    const sanitized = sanitizeLlmDrift(llm);
    if (!sanitized) continue;
    const overlapIdx = drifts.findIndex((d) => overlaps(d, sanitized));
    if (overlapIdx >= 0) {
      drifts[overlapIdx] = { ...drifts[overlapIdx], ...sanitized, source: "llm" };
    } else {
      drifts.push(sanitized);
    }
  }

  return { drifts, stats };
}

/** Overlap test for the merge step: location equality or claim-text match. */
function overlaps(det: DriftCandidate, llm: DriftCandidate): boolean {
  if (det.doc_path !== undefined && llm.doc_path !== undefined) {
    if (det.doc_path === llm.doc_path && det.doc_line === llm.doc_line) return true;
  }
  const a = det.doc_claim.trim().toLowerCase();
  const b = llm.doc_claim.trim().toLowerCase();
  if (a.length >= 8 && b.includes(a)) return true;
  if (b.length >= 8 && a.includes(b)) return true;
  return false;
}

/**
 * Sanitize every string of an LLM drift before persistence
 * (docs/diff-logic.md §3.5 + docs/security.md §4/§5): secret strip, markdown
 * sanitize; claims that were entirely a secret are dropped.
 */
function sanitizeLlmDrift(d: DriftCandidate): DriftCandidate | null {
  const claim = stripSecrets(d.doc_claim);
  if (isOnlySecret(d.doc_claim)) return null;
  const reality = stripSecrets(d.code_reality);
  const fix = stripSecrets(d.proposed_fix);
  if (!claim || !reality || !fix) return null;
  return {
    ...d,
    doc_claim: claim.slice(0, 500),
    code_reality: reality.slice(0, 500),
    proposed_fix: fix.slice(0, 4000),
  };
}
