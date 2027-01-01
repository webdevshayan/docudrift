import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExtractCollector, sortSymbolsForPayload } from "@/lib/extract/caps";
import { extractSymbols } from "@/lib/extract/symbols";
import { extractClaimsFromFiles } from "@/lib/extract/claims";
import { buildPayload, buildUserMessage, SYSTEM_PROMPT } from "@/lib/diff/prompt";
import { parseLlmDiffOutput } from "@/lib/diff/parse";
import { callLlmDiff, getLlmConfig } from "@/lib/diff/llm";

/**
 * LIVE validation (skipped unless RUN_LLM_VALIDATION=1): one real OpenRouter
 * diff call against the drift-app fixture payload to prove the pipeline
 * end-to-end, recording the model output as tests/fixtures/llm/diff-response.json
 * for the offline cassette tests. All other tests run fully offline.
 */
const RUN = process.env.RUN_LLM_VALIDATION === "1" && Boolean(process.env.OPENROUTER_API_KEY);
const fixtureDir = join(import.meta.dirname, "../fixtures/repos/drift-app");

describe.skipIf(!RUN)("live LLM diff validation (OpenRouter)", () => {
  it("diffs the fixture repo and records the response fixture", async () => {
    const files: Array<{ path: string; bytes: Uint8Array }> = [];
    const walk = (rel: string) => {
      for (const name of readdirSync(join(fixtureDir, rel)).sort()) {
        const sub = rel ? `${rel}/${name}` : name;
        const st = statSync(join(fixtureDir, sub));
        if (st.isDirectory()) walk(sub);
        else files.push({ path: sub, bytes: new Uint8Array(readFileSync(join(fixtureDir, sub))) });
      }
    };
    walk("");

    const collector = new ExtractCollector(Date.now() + 60_000);
    extractSymbols(files, collector);
    const symbols = sortSymbolsForPayload(collector.symbols);
    extractClaimsFromFiles(files, symbols, collector);
    expect(symbols.length).toBeGreaterThan(5);
    expect(collector.claims.length).toBeGreaterThan(5);

    const { payload } = buildPayload(symbols, collector.claims);
    const config = getLlmConfig({ apiKey: process.env.OPENROUTER_API_KEY as string });
    expect(config).not.toBeNull();
    const text = await callLlmDiff(config as NonNullable<ReturnType<typeof getLlmConfig>>, SYSTEM_PROMPT, buildUserMessage(payload), payload.claims.length);

    const parsed = parseLlmDiffOutput(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.drifts.length).toBeGreaterThan(0);
      console.log("live diff drifts:", parsed.drifts.map((d) => `${d.category}@${d.confidence}`).join(", "));
    }

    // Record as the offline cassette (model output about fixture content — no secrets).
    writeFileSync(
      join(import.meta.dirname, "../fixtures/llm/diff-response.json"),
      JSON.stringify(text, null, 2),
      "utf8",
    );
  }, 60_000);
});
