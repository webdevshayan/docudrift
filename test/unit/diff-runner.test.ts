import { describe, it, expect, vi } from "vitest";
import { runDiff } from "@/lib/diff/runner";
import { getLlmConfig } from "@/lib/diff/llm";
import type { CodeSymbol, DocClaim } from "@/lib/extract/types";
import { readFileSync } from "node:fs";

const fixtureText = JSON.parse(
  readFileSync(new URL("../fixtures/llm/diff-response.json", import.meta.url), "utf8"),
) as string;

const symbol: CodeSymbol = {
  symbol_type: "route",
  name: "/api/scan/run POST",
  path: "app/api/scan/run/route.ts",
  line: 2,
  signature_hint: "http handler",
};

const claim: DocClaim = {
  claim: "Set `MISSING_VAR` in .env",
  doc_path: "README.md",
  doc_line: 9,
  kind: "env",
  confidence_hint: 0.9,
};

const llmConfig = (content: string, fetchImpl?: typeof fetch) => ({
  baseUrl: "https://mock.local/api/v1",
  apiKey: "mock-key",
  model: "mock-model",
  fetchImpl: fetchImpl ?? (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }) as Response),
});

describe("diff runner (docs/diff-logic.md §1–§5)", () => {
  it("no LLM config ⇒ deterministic pass alone stands", async () => {
    const res = await runDiff([symbol], [claim], { llmConfig: null });
    expect(res.stats.llmUsed).toBe(false);
    expect(res.drifts.length).toBeGreaterThan(0);
    expect(res.drifts.every((d) => d.source === "deterministic")).toBe(true);
  });

  it("LLM drifts merge with deterministic pass; LLM wins on overlap with richer prose", async () => {
    const llmDrift = {
      doc_claim: "Set `MISSING_VAR` in .env before running the app so configuration loads.",
      code_reality: "No code path reads `MISSING_VAR` anywhere in the scanned source tree.",
      confidence: 0.97,
      proposed_fix: "Remove the `MISSING_VAR` setup line from README.md (line 9) — the app never reads it.",
      category: "env",
    };
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig(JSON.stringify([llmDrift])) });
    const envDrifts = res.drifts.filter((d) => d.category === "env");
    expect(envDrifts).toHaveLength(1); // merged, not duplicated
    expect(envDrifts[0]?.source).toBe("llm"); // LLM wins the slot
    expect(envDrifts[0]?.confidence).toBe(0.97);
    expect(res.stats.llmUsed).toBe(true);
    expect(res.stats.llmParseFailed).toBe(false);
  });

  it("LLM omission keeps the deterministic drift (common failure mode)", async () => {
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig(JSON.stringify([])) });
    const envDrifts = res.drifts.filter((d) => d.category === "env" && d.source === "deterministic");
    expect(envDrifts.length).toBe(1);
  });

  it("LLM network failure ⇒ deterministic-only result, stats.llmError set", async () => {
    const failing: typeof fetch = vi.fn(async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig("", failing) });
    expect(res.stats.llmUsed).toBe(true);
    expect(res.stats.llmError).toContain("connection refused");
    expect(res.stats.llmParseFailed).toBe(false);
    expect(res.drifts.every((d) => d.source === "deterministic")).toBe(true);
  });

  it("LLM parse failure (prose output) ⇒ llmParseFailed=true, deterministic-only", async () => {
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig("I cannot produce JSON for this request.") });
    expect(res.stats.llmParseFailed).toBe(true);
    expect(res.drifts.every((d) => d.source === "deterministic")).toBe(true);
  });

  it("NEVER sends raw file contents: the request payload is structured lists only", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const capture: typeof fetch = (async (input: string, init?: RequestInit) => {
      requests.push({ url: input, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await runDiff([symbol], [claim], { llmConfig: llmConfig("", capture) });
    expect(requests).toHaveLength(1);
    const { url, body } = requests[0] as { url: string; body: string };
    expect(url).toContain("/chat/completions");
    const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
    const user = parsed.messages.find((m) => m.role === "user");
    expect(user?.content).toBeDefined();
    // structured lists only — no code dump fields
    expect(user?.content).not.toContain("signature_hint");
    const payload = JSON.parse(user?.content ?? "{}") as { symbols: unknown[]; claims: unknown[] };
    expect(Array.isArray(payload.symbols)).toBe(true);
    expect(Array.isArray(payload.claims)).toBe(true);
    expect(JSON.stringify(payload).length).toBeLessThanOrEqual(60 * 1024);
  });

  it("secret-looking content in claims is redacted before it reaches the LLM", async () => {
    let seen = "";
    const capture: typeof fetch = (async (_input: string, init?: RequestInit) => {
      seen = String(init?.body ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const secretClaim: DocClaim = {
      claim: "Use token sk-abcdefABCDEF1234567890 for the API",
      doc_path: "README.md",
      doc_line: 3,
      kind: "env",
      confidence_hint: 0.9,
    };
    await runDiff([symbol], [secretClaim], { llmConfig: llmConfig("", capture) });
    expect(seen).not.toContain("sk-abcdefABCDEF1234567890");
    expect(seen).toContain("[REDACTED]");
  });

  it("model echo of secrets is redacted before persistence (defense in depth)", async () => {
    const echo = JSON.stringify([
      {
        doc_claim: "Set `TOKEN_VAR` to ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
        code_reality: "not read",
        confidence: 0.95,
        proposed_fix: "Remove `TOKEN_VAR` from docs.",
        category: "env",
      },
    ]);
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig(echo) });
    const llmDrift = res.drifts.find((d) => d.source === "llm");
    expect(llmDrift?.doc_claim).not.toContain("ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");
    expect(llmDrift?.doc_claim).toContain("[REDACTED]");
  });

  it("default config comes from env (getLlmConfig null when key missing)", () => {
    expect(getLlmConfig({ apiKey: "" })).toBeNull();
    expect(getLlmConfig({ apiKey: "k", baseUrl: "https://x", model: "m" })).toMatchObject({ model: "m" });
  });

  it("recorded fixture text flows through parse+merge (offline cassette)", async () => {
    const res = await runDiff([symbol], [claim], { llmConfig: llmConfig(fixtureText) });
    expect(res.stats.llmParseFailed).toBe(false);
    expect(res.drifts.some((d) => d.source === "llm")).toBe(true);
  });
});
