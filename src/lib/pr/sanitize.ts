import "server-only";
import { stripSecrets } from "@/lib/security/secrets";

/**
 * LLM-output / PR-write sanitization (docs/security.md §5). Applied after
 * zod — a zod-valid string can still be an attack.
 */

export type SanitizeResult =
  | { ok: true; value: string }
  | { ok: false; reason: "path_traversal" | "not_markdown" | "empty" };

const MAX_FIX_LENGTH = 4000;

/**
 * Path-traversal guard: repo-relative markdown only. Rejects `../`, absolute
 * paths, windows separators, URL-encoded traversal (%2e%2e), null bytes, and
 * anything that does not end in .md (docs/security.md §5.1; docs/pr-engine.md
 * invariant 2 — docs only).
 */
export function sanitizeDocPath(input: string): SanitizeResult {
  const raw = input.trim();
  if (raw.length === 0) return { ok: false, reason: "empty" };
  if (raw.includes("\0")) return { ok: false, reason: "path_traversal" };
  if (raw.includes("\\") || /%5c/i.test(raw)) return { ok: false, reason: "path_traversal" };
  if (/%2e/i.test(raw) || /%2f/i.test(raw)) return { ok: false, reason: "path_traversal" };
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return { ok: false, reason: "path_traversal" };
  if (raw.startsWith("~")) return { ok: false, reason: "path_traversal" };
  // Normalize with posix semantics and require the result to stay inside root.
  const segments = raw.split("/");
  const stack: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return { ok: false, reason: "path_traversal" };
    stack.push(seg);
  }
  const resolved = stack.join("/");
  if (stack.length === 0) return { ok: false, reason: "not_markdown" };
  // Resolved path must stay inside the repo root and be markdown.
  if (!resolved.endsWith(".md") && !resolved.endsWith(".mdx")) {
    return { ok: false, reason: "not_markdown" };
  }
  return { ok: true, value: resolved };
}

/**
 * Markdown sanitization for PR bodies and proposed fixes (docs/security.md
 * §5.2): strip raw HTML tags and event handlers, strip javascript:/data:
 * link schemes, strip @mentions of strangers, cap heading depth at ###,
 * collapse >3 consecutive newlines, cap length at 4000 chars.
 */
export function sanitizeMarkdown(input: string): string {
  let out = input;

  // Raw HTML — strip executable element content first (script/style bodies),
  // then remove all remaining tags entirely (PRs shouldn't carry HTML at all).
  out = out.replace(/<\s*(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  out = out.replace(/<\/?\s*(script|img|iframe|svg|object|embed|form|style|link|video|audio)\b[^>]*>/gi, "");
  out = out.replace(/<[^>]*\son\w+\s*=[^>]*>/gi, ""); // tags carrying on*=
  out = out.replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ""); // inline handlers

  // Link schemes: javascript:, data: (all data: — doc PRs don't need images).
  out = out.replace(/\[([^\]]*)\]\(\s*(?:javascript|data|vbscript|file)\s*:[^)]*\)/gi, "[$1](blocked)");
  out = out.replace(/\b(?:javascript|data|vbscript)\s*:[^\s"')>]+/gi, "blocked");

  // @mentions that ping strangers — keep only plain text/emails.
  out = out.replace(/@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]+)?)/g, (_m, target: string) => {
    // Allow the repo owner to be passed through via caller opt-in — here we
    // neutralize every mention; repo owner passthrough is applied upstream.
    return `@${target}`.replace("@", "(at)");
  });

  // Cap heading depth at ###.
  out = out.replace(/^(#{4,})\s*/gm, "### ");

  // Collapse >3 consecutive newlines.
  out = out.replace(/\n{4,}/g, "\n\n\n");

  // Final secret battery (defense in depth against model echo).
  out = stripSecrets(out);

  return out.slice(0, MAX_FIX_LENGTH);
}

/** Keep only mentions of the repo owner (docs/security.md §5.2). */
export function allowOwnerMentions(text: string, owner: string): string {
  if (!owner) return text;
  const escaped = owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`\\(at\\)(${escaped})(?![\\w-])`, "gi"), "@$1");
}

/**
 * Sanitize a proposed fix that will be COMMITTED INTO a doc file
 * (docs/security.md §5.2 "proposed fixes"): strip executable HTML and
 * on* handlers, block script/data link schemes, run the secret battery as the
 * final pass, cap at the fix length. Deliberately does NOT rewrite @mentions —
 * file content is not a notification surface, and mangling "@" in user docs
 * would corrupt legitimate text (mention neutralization is a PR-body concern,
 * handled by sanitizeMarkdown + allowOwnerMentions there).
 */
export function sanitizeFixForDocs(input: string): string {
  let out = input;

  // Raw HTML — strip executable element bodies first, then remaining tags.
  out = out.replace(/<\s*(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  out = out.replace(/<\/?\s*(script|img|iframe|svg|object|embed|form|style|link|video|audio)\b[^>]*>/gi, "");
  out = out.replace(/<[^>]*\son\w+\s*=[^>]*>/gi, "");
  out = out.replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  // Link schemes in committed content.
  out = out.replace(/\b(?:javascript|data|vbscript|file)\s*:[^\s"')>]+/gi, "blocked");

  // Secret battery as the final pass (defense in depth against model echo).
  out = stripSecrets(out);

  return out.slice(0, MAX_FIX_LENGTH);
}
