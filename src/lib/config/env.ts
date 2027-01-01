import "server-only";
import { z } from "zod";

/**
 * Server-only env (docs/architecture.md §4 rule 7). Everything is optional at
 * *boot* so `next build` and a cold serverless box never crash; features that
 * need a variable fail explicitly at the point of use via the require* helpers.
 *
 * DATABASE_URL: libsql:// in production; file: for dev/CI. When unset in a
 * serverless runtime (Vercel) we fall back to file:/tmp/docudrift.db and the
 * app reports degraded:true from /api/health instead of crashing.
 */
const schema = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_AUTH_TOKEN: z.string().min(1).optional(),
  LLM_BASE_URL: z.string().url().optional(),
  LLM_API_KEY: z.string().min(1).optional(),
  // Production deployments may name the key OPENROUTER_API_KEY directly.
  // Lenient: CI sets it to "" — an empty value means unset.
  OPENROUTER_API_KEY: z.string().optional(),
  LLM_DIFF_MODEL: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(16).optional(),
  CRON_SECRET: z.string().min(8).optional(),
  WEBHOOK_SECRET: z.string().min(8).optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // Only possible if an optional var is present but malformed — still a boot
  // failure, but the message never echoes the value itself (docs/security.md §8).
  const keys = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
  throw new Error(`Invalid environment configuration for: ${keys}`);
}

const env = parsed.data;
export const IS_SERVERLESS = process.env.VERCEL === "1";

export const DATABASE_URL: string =
  env.DATABASE_URL ?? (IS_SERVERLESS ? "file:/tmp/docudrift.db" : "file:./data/docudrift.db");

/** True when DATABASE_URL was missing and the /tmp fallback kicked in. */
export const DATABASE_DEGRADED: boolean = env.DATABASE_URL === undefined;
export const DATABASE_AUTH_TOKEN: string | undefined = env.DATABASE_AUTH_TOKEN;

export const LLM_BASE_URL = env.LLM_BASE_URL ?? "https://openrouter.ai/api/v1";
export const LLM_API_KEY = env.LLM_API_KEY ?? (env.OPENROUTER_API_KEY || undefined);
export const LLM_DIFF_MODEL = env.LLM_DIFF_MODEL ?? "meta-llama/llama-3.3-70b-instruct";
export const SESSION_SECRET = env.SESSION_SECRET;
export const CRON_SECRET = env.CRON_SECRET;
export const WEBHOOK_SECRET = env.WEBHOOK_SECRET;

export const APP_VERSION = "0.6.0";

/** Throws (with a message naming the variable, never its value) when unset. */
export function requireEnv(name: "SESSION_SECRET" | "CRON_SECRET" | "WEBHOOK_SECRET"): string {
  const v = env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

export function isCronSecretConfigured(): boolean {
  return Boolean(env.CRON_SECRET);
}

/**
 * Health-probe + LLM-client agreement (docs/api.md §3): true when EITHER key
 * name is set. The LLM client composes LLM_API_KEY ?? OPENROUTER_API_KEY (see
 * the LLM_API_KEY export above), so this must check both — checking only the
 * raw env value made /api/health report llm:"missing" on deployments that name
 * the key OPENROUTER_API_KEY while scans ran fine.
 */
export function isLlmConfigured(): boolean {
  return Boolean(env.LLM_API_KEY || env.OPENROUTER_API_KEY);
}

export function isWebhookConfigured(): boolean {
  return Boolean(env.WEBHOOK_SECRET);
}
