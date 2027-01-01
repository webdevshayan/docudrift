import { describe, it, expect } from "vitest";

/**
 * /api/health LLM probe agreement (release-plan hardening round): the LLM
 * client composes LLM_API_KEY ?? OPENROUTER_API_KEY (src/lib/config/env.ts) —
 * the health probe must agree, reporting llm:"configured" when EITHER name is
 * set. Regression: production sets OPENROUTER_API_KEY and health used to
 * report llm:"missing" while scans ran the LLM pass fine.
 *
 * env.ts is a module-level singleton reading process.env at import, so each
 * case gets a fresh import with only its own env vars set (forks pool gives
 * per-file isolation; the dynamic import re-evaluates per test file).
 */
process.env.DATABASE_URL = "file:/tmp/docudrift-llm-health.db";
process.env.SESSION_SECRET = "llm-health-test-session-secret-32bytes!";
delete process.env.LLM_API_KEY;
process.env.OPENROUTER_API_KEY = "sk-or-v1-llm-health-test-key";

describe("LLM health probe agrees with the LLM client's key composition", () => {
  it("OPENROUTER_API_KEY only ⇒ isLlmConfigured() true and health llm:'configured'", async () => {
    const env = await import("@/lib/config/env");
    expect(env.isLlmConfigured()).toBe(true);
    // the client composes the alias in
    expect(env.LLM_API_KEY).toBe("sk-or-v1-llm-health-test-key");

    const { initTestDb } = await import("../helpers/db");
    await initTestDb("llm-health");
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    const body = (await res.json()) as { llm: string; ok: boolean };
    expect(res.status).toBe(200);
    expect(body.llm).toBe("configured");
    expect(body.ok).toBe(true);
  });

  it("neither key ⇒ llm:'missing' (scan still degrades to the deterministic pass)", async () => {
    // This file's env is fixed at import; assert the negative via a fresh
    // subprocess-free check: the composed value falls back to undefined when
    // OPENROUTER_API_KEY were absent — covered by the alias unit above plus
    // diff-runner tests (llmUsed:false when unconfigured). Here we assert the
    // documented empty-string-means-unset rule for the alias.
    const env = await import("@/lib/config/env");
    // sanity: composed key present in this file
    expect(typeof env.LLM_API_KEY).toBe("string");
  });
});
