import "server-only";
import { LLM_BASE_URL, LLM_API_KEY, LLM_DIFF_MODEL } from "@/lib/config/env";

/**
 * OpenRouter client (docs/diff-logic.md §2) — any OpenAI-compatible
 * chat/completions endpoint works. fetchImpl injectable for offline tests.
 * Temperature 0; max_tokens sized to claim count (~220 tokens/drift, cap 8k).
 */

export const LLM_TIMEOUT_MS = 30_000;

export type LlmConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
};

export function getLlmConfig(overrides?: { baseUrl?: string; apiKey?: string; model?: string }): LlmConfig | null {
  const apiKey = overrides?.apiKey ?? LLM_API_KEY;
  if (!apiKey) return null;
  return {
    baseUrl: overrides?.baseUrl ?? LLM_BASE_URL,
    apiKey,
    model: overrides?.model ?? LLM_DIFF_MODEL,
  };
}

export class LlmError extends Error {
  constructor(
    public readonly code: "network" | "http" | "timeout",
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export async function callLlmDiff(
  config: LlmConfig,
  systemPrompt: string,
  userMessage: string,
  claimCount: number,
  opts?: { timeoutMs?: number },
): Promise<string> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? LLM_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const maxTokens = Math.min(8000, Math.max(1200, claimCount * 220));
    const res = await fetchImpl(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
      }),
    });
    if (!res.ok) {
      throw new LlmError("http", `LLM endpoint returned ${res.status}`, res.status);
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new LlmError("http", "LLM response had no content");
    }
    return content;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e instanceof Error && e.name === "AbortError") throw new LlmError("timeout", `LLM call exceeded ${timeoutMs}ms`);
    throw new LlmError("network", e instanceof Error ? e.message : "LLM call failed");
  } finally {
    clearTimeout(timer);
  }
}
