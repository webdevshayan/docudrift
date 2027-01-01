import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { parseLlmDiffOutput, extractJsonArrayText, DriftSchema } from "@/lib/diff/parse";
import { buildPayload, LLM_PAYLOAD_CAP_BYTES } from "@/lib/diff/prompt";
import type { CodeSymbol, DocClaim } from "@/lib/extract/types";

const fixtureText = JSON.parse(
  readFileSync(new URL("../fixtures/llm/diff-response.json", import.meta.url), "utf8"),
) as string;

const validItem = {
  doc_claim: "Set MISSING_ENV_VAR in .env",
  code_reality: "No MISSING_ENV_VAR env read exists.",
  confidence: 0.95,
  proposed_fix: "Remove the `MISSING_ENV_VAR` mention from README.md line 9.",
  category: "env",
};

describe("LLM output parse (docs/diff-logic.md §3)", () => {
  it("parses a clean JSON array into validated drifts", () => {
    const res = parseLlmDiffOutput(JSON.stringify([validItem]));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.drifts).toHaveLength(1);
      expect(res.drifts[0]?.category).toBe("env");
      expect(res.drifts[0]?.source).toBe("llm");
    }
  });

  it("strips markdown fences and surrounding prose", () => {
    const wrapped = "Here you go:\n```json\n" + JSON.stringify([validItem]) + "\n```\nDone.";
    const res = parseLlmDiffOutput(wrapped);
    expect(res.ok).toBe(true);
    expect(extractJsonArrayText("noise [1,2] noise")).toBe("[1,2]");
  });

  it("non-array output ⇒ parse failure (LLM pass discarded)", () => {
    expect(parseLlmDiffOutput("I am sorry, I cannot help").ok).toBe(false);
    expect(parseLlmDiffOutput('{"drifts"').ok).toBe(false); // unparseable object fragment
    expect(parseLlmDiffOutput("[broken").ok).toBe(false);
  });

  it("invalid items are dropped individually — one bad row never voids the batch", () => {
    const good = { ...validItem };
    const bad = { ...validItem, confidence: 2.5 }; // out of range
    const worse = { doc_claim: "", code_reality: "x", confidence: 0.5, proposed_fix: "y", category: "nope" };
    const res = parseLlmDiffOutput(JSON.stringify([good, bad, worse, good]));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.drifts).toHaveLength(2);
      expect(res.invalidCount).toBe(2);
    }
  });

  it("zod schema bounds per docs/diff-logic.md §3", () => {
    expect(DriftSchema.safeParse({ ...validItem, proposed_fix: "x".repeat(4001) }).success).toBe(false);
    expect(DriftSchema.safeParse({ ...validItem, doc_claim: "x".repeat(501) }).success).toBe(false);
    expect(DriftSchema.safeParse({ ...validItem, category: "other" }).success).toBe(false);
    expect(DriftSchema.safeParse({ ...validItem, confidence: -0.1 }).success).toBe(false);
  });

  it("recorded LLM fixture parses into drifts (captured from a real OpenRouter call)", () => {
    const res = parseLlmDiffOutput(fixtureText);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.drifts.length).toBeGreaterThan(0);
      for (const d of res.drifts) {
        expect(["env", "endpoint", "symbol", "cli", "behavior"]).toContain(d.category);
        expect(d.confidence).toBeGreaterThanOrEqual(0);
        expect(d.confidence).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("payload builder (docs/diff-logic.md §1)", () => {
  const symbol: CodeSymbol = {
    symbol_type: "route",
    name: "/api/x GET",
    path: "app/api/x/route.ts",
    line: 1,
    signature_hint: "",
  };

  it("payload contains structured lists only — compact (type/name/path/line) rows", () => {
    const { payload } = buildPayload([symbol], []);
    expect(JSON.stringify(payload)).not.toContain("signature_hint");
    expect(payload.symbols[0]).toEqual({ type: "route", name: "/api/x GET", path: "app/api/x/route.ts", line: 1 });
  });

  it("payload fits the 60KB cap: truncates behavior claims first, keeps env/endpoint", () => {
    const claims: DocClaim[] = [];
    for (let i = 0; i < 900; i++) {
      claims.push({
        claim: `This behavioral sentence ${i} about defaults to something is long enough to be nominated for review because it supports claims and requires confirmation ${"x".repeat(60)}.`,
        doc_path: "README.md",
        doc_line: i + 1,
        kind: "behavior",
        confidence_hint: 0.4,
      });
    }
    claims.push({ claim: "POST /api/scan/run", doc_path: "docs/api.md", doc_line: 5, kind: "endpoint", confidence_hint: 0.9 });
    claims.push({ claim: "Set TOKEN_ENV_VAR", doc_path: "README.md", doc_line: 8, kind: "env", confidence_hint: 0.9 });
    const { payload, truncated } = buildPayload([symbol], claims);
    const size = JSON.stringify(payload).length;
    expect(size).toBeLessThanOrEqual(LLM_PAYLOAD_CAP_BYTES);
    expect(truncated).toBe(true);
    expect(payload.claims.some((c) => c.kind === "endpoint")).toBe(true);
    expect(payload.claims.some((c) => c.kind === "env")).toBe(true);
  });
});
