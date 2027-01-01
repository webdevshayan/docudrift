import { z } from "zod";
import type { DriftCandidate } from "@/lib/extract/types";

/**
 * Strict JSON parse + zod validation of LLM output (docs/diff-logic.md §3).
 * Parse failure or non-array ⇒ the whole LLM pass is discarded (caller sets
 * stats_json.llmParseFailed). Invalid items are dropped individually — a
 * single bad row never voids the batch. Never retries more than once with a
 * "reply with only the JSON array" nudge (docs/diff-logic.md §3.2) — the
 * retry decision lives in runner.ts.
 */

export const DriftSchema = z.object({
  doc_claim: z.string().min(1).max(500),
  code_reality: z.string().min(1).max(500),
  confidence: z.number().min(0).max(1),
  proposed_fix: z.string().min(1).max(4000),
  category: z.enum(["env", "endpoint", "symbol", "cli", "behavior"]),
});

export const DiffOutputSchema = z.array(DriftSchema).max(200);

export type ParseResult =
  | { ok: true; drifts: DriftCandidate[]; invalidCount: number }
  | { ok: false; reason: "no_json_array" | "schema_batch" };

/** Strip code fences if the model wrapped output anyway; isolate the array. */
export function extractJsonArrayText(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? text;
  const first = candidate.indexOf("[");
  const last = candidate.lastIndexOf("]");
  if (first === -1 || last === -1 || last <= first) return null;
  return candidate.slice(first, last + 1);
}

export function parseLlmDiffOutput(text: string): ParseResult {
  const arrayText = extractJsonArrayText(text);
  if (!arrayText) return { ok: false, reason: "no_json_array" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(arrayText);
  } catch {
    return { ok: false, reason: "no_json_array" };
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: "no_json_array" };
  if (!DiffOutputSchema.safeParse(parsed.slice(0, 200)).success && parsed.length > 200) {
    return { ok: false, reason: "schema_batch" };
  }
  const drifts: DriftCandidate[] = [];
  let invalidCount = 0;
  for (const item of parsed.slice(0, 200)) {
    const res = DriftSchema.safeParse(item);
    if (res.success) {
      drifts.push({ ...res.data, source: "llm" });
    } else {
      invalidCount += 1;
    }
  }
  return { ok: true, drifts, invalidCount };
}
