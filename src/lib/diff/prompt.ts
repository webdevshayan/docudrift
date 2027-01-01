import "server-only";
import { stripSecrets } from "@/lib/security/secrets";
import type { CodeSymbol, DocClaim } from "@/lib/extract/types";

/**
 * Prompt builder (docs/diff-logic.md §1–2). Structured lists ONLY — the
 * payload is two compact JSON arrays (symbols, claims). Raw file contents
 * never reach the LLM: that is a hard product invariant.
 */

export const PROMPT_VERSION = "diff-v1";
export const LLM_PAYLOAD_CAP_BYTES = 60 * 1024;

const SYSTEM_PROMPT = `You are a documentation-drift auditor.
You receive two JSON arrays:
- "symbols": what the code actually has (routes, env reads, db tables, exports, functions, classes, cli flags, scripts), each with type/name/path/line.
- "claims": what the documentation says, each with claim/path/line/kind (env|endpoint|symbol|cli|behavior)/hint.

For each claim decide whether the codebase matches it. Report drifts only — cases where the docs and the code disagree:
- "env": an env var documented but never read by code, or read but never documented.
- "endpoint": a route documented without a matching route in code, or with the wrong HTTP method.
- "symbol": a documented identifier missing or renamed in code.
- "cli": a documented command or flag that does not exist in code.
- "behavior": docs claim behavior the code contradicts (e.g. "defaults to X", "supports Y").

Confidence is calibrated 0.0-1.0: exact absence of a documented env var with zero code reads = 0.95; weak behavioral mismatch = 0.4-0.6. Do not report things you are not reasonably sure about.

Output: a strict JSON array only — no prose, no markdown fences, no explanation outside the JSON. Each item:
{"doc_claim": "...", "code_reality": "...", "confidence": 0.0, "proposed_fix": "markdown snippet replacing the offending doc line", "category": "env|endpoint|symbol|cli|behavior"}
The proposed_fix must be line-replaceable markdown for the doc line cited in doc_claim.`;

export type LlmPayload = {
  symbols: Array<{ type: string; name: string; path: string; line: number }>;
  claims: Array<{ claim: string; path: string; doc_line: number; kind: string; hint: number }>;
};

/** Compact, secret-stripped view of a symbol for the LLM payload. */
function symbolView(s: CodeSymbol): LlmPayload["symbols"][number] {
  return {
    type: s.symbol_type,
    name: stripSecrets(s.name).slice(0, 200),
    path: stripSecrets(s.path).slice(0, 300),
    line: s.line,
  };
}

/** Claim view: secret-stripped; entirely-secret claims are dropped upstream. */
function claimView(c: DocClaim): LlmPayload["claims"][number] {
  return {
    claim: stripSecrets(c.claim).slice(0, 200),
    path: stripSecrets(c.doc_path).slice(0, 300),
    doc_line: c.doc_line,
    kind: c.kind,
    hint: c.confidence_hint,
  };
}

/**
 * Build the LLM input payload, capped at 60 KB (docs/diff-logic.md §1):
 * if over, claims are truncated first — drop low-hint behavior claims, then
 * keep endpoint/env claims — until it fits. Symbols keep routes/env first
 * (caller passes pre-sorted symbols).
 */
export function buildPayload(symbols: CodeSymbol[], claims: DocClaim[]): { payload: LlmPayload; truncated: boolean } {
  let symViews = symbols.map(symbolView);
  let claimViews = claims.map(claimView);
  let truncated = false;

  const fits = () => JSON.stringify({ symbols: symViews, claims: claimViews }).length <= LLM_PAYLOAD_CAP_BYTES;

  if (!fits()) {
    // Pass 1: drop behavior claims (hint 0.4) from the tail.
    const keep = claimViews.filter((c) => c.kind !== "behavior");
    const dropped = claimViews.length - keep.length;
    if (dropped > 0) {
      truncated = true;
      claimViews = keep;
    }
  }
  if (!fits()) {
    // Pass 2: drop symbol-kind claims.
    const keep = claimViews.filter((c) => c.kind !== "symbol");
    if (keep.length < claimViews.length) {
      truncated = true;
      claimViews = keep;
    }
  }
  if (!fits()) {
    // Pass 3: keep endpoint/env claims, then cli, then behavior; hard-cut tail.
    const priority = (c: LlmPayload["claims"][number]) => (c.kind === "endpoint" || c.kind === "env" ? 0 : c.kind === "cli" ? 1 : 2);
    const sorted = [...claimViews].sort((a, b) => priority(a) - priority(b));
    const keep: LlmPayload["claims"][number][] = [];
    for (const c of sorted) {
      keep.push(c);
      if (!fits()) {
        keep.pop();
        break;
      }
    }
    truncated = true;
    claimViews = keep;
  }
  if (!fits()) {
    // Pass 4: truncate symbols tail (they are pre-sorted high-signal first).
    let lo = 0;
    let hi = symViews.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      symViews = symbols.slice(0, mid).map(symbolView);
      if (fits()) lo = mid;
      else hi = mid - 1;
    }
    symViews = symbols.slice(0, lo).map(symbolView);
    truncated = true;
  }

  return { payload: { symbols: symViews, claims: claimViews }, truncated };
}

export function buildUserMessage(payload: LlmPayload): string {
  return JSON.stringify(payload);
}

export { SYSTEM_PROMPT };
