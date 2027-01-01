import "server-only";

/**
 * Secret-pattern stripping (docs/security.md §4) — gitleaks-style battery,
 * applied to every string field that leaves the worker: LLM payloads, PR
 * bodies, evidence lines, stored claims, symbol signature_hints, and LLM
 * output (model echo defense). Matches are replaced with [REDACTED]; a string
 * that was *entirely* a secret is dropped by the caller via isOnlySecret().
 */

export const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Generic key=value: api_key=..., "secret": "..." (8+ value chars)
  { name: "generic_key_value", re: /\b(api[_-]?key|secret|token|password|passwd|auth)\b["']?\s*[:=]\s*["'][^"']{8,}["']/gi },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: "github_fine_grained", re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { name: "openai_anthropic_openrouter", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe_key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "telegram_bot", re: /\b[0-9]{8,10}:AA[A-Za-z0-9_-]{33}\b/g },
  { name: "jwt", re: /\beyJhbGciOi[A-Za-z0-9_.-]{20,}\b/g },
  { name: "private_key_block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY(?: BLOCK)?-----/g },
  { name: "libsql_auth_url", re: /libsql:\/\/[^\s?"']+\?authToken=[^\s&"']+/g },
];

export const REDACTED = "[REDACTED]";

/** Apply the full battery to a string. */
export function stripSecrets(input: string): string {
  let out = input;
  for (const { re } of SECRET_PATTERNS) {
    // fresh lastIndex per use — patterns carry the g flag
    re.lastIndex = 0;
    out = out.replace(re, REDACTED);
  }
  return out;
}

/**
 * True when a string is (after trimming) entirely a secret match — the caller
 * drops such claims rather than storing "[REDACTED]" as a claim.
 */
export function isOnlySecret(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed.length === 0) return false;
  return stripSecrets(trimmed) === REDACTED;
}

/** Apply the battery to every string field of an arbitrary JSON-ish object. */
export function stripSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return stripSecrets(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => stripSecretsDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripSecretsDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}
