import type { CodeSymbol } from "../types";

/**
 * Claim matchers (docs/extraction.md §3) — shared by the claim extractor and
 * the deterministic diff pass (which re-derives structured fields from the
 * stored claim text, docs/diff-logic.md §5).
 */

// ---- env ---------------------------------------------------------------

const ENV_STOPWORDS = new Set([
  "TODO", "NOTE", "README", "HTTP", "HTTPS", "JSON", "URL", "API", "GET", "POST", "PUT",
  "PATCH", "DELETE", "HEAD", "OPTIONS", "PATH", "HOME", "USER", "LANG", "TLS", "SSL",
  "ID", "OK", "NULL", "TRUE", "FALSE", "CLI", "SDK", "UTC", "ISO", "CSS", "HTML", "XML",
  "SQL", "YML", "YAML", "MD", "CVE", "GH", "CI", "CD", "DNS", "IP", "TCP", "UDP", "RAM",
  "CPU", "GPU", "UUID", "UTF", "SSH", "WIP", "FAQ", "TLDR", "MIT", "OS",
]);

export const RE_BARE_ENV_TOKEN = /\b([A-Z][A-Z0-9_]{2,})\b/g;
export const RE_ENV_ASSIGN = /\b([A-Z][A-Z0-9_]{2,})\s*=/g;
export const RE_ENV_DOT_MENTION = /(?:process|import\.meta)\.env\.([A-Z][A-Z0-9_]*)/g;

/**
 * All env var names mentioned in a piece of doc text. Stopwords are excluded
 * *unless* the code actually reads them (docs/extraction.md §3.2 — "the diff
 * decides"), which is why the caller can pass the set of env_read symbols.
 */
export function extractEnvNames(text: string, codeEnvReads?: Set<string>): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (n: string | undefined) => {
    if (!n) return;
    if (seen.has(n)) return;
    if (ENV_STOPWORDS.has(n) && !codeEnvReads?.has(n)) return;
    seen.add(n);
    names.push(n);
  };
  for (const m of text.matchAll(RE_ENV_DOT_MENTION)) add(m[1]);
  for (const m of text.matchAll(RE_ENV_ASSIGN)) add(m[1]);
  for (const m of text.matchAll(RE_BARE_ENV_TOKEN)) add(m[1]);
  return names;
}

// ---- endpoint ----------------------------------------------------------

export const RE_ENDPOINT_ANY = /(?:GET|POST|PUT|PATCH|DELETE)?\s*`?(\/(?:api|v\d)\/[\w\-./:{}[\]]+)`?/i;
export const RE_VERB = /\b(GET|POST|PUT|PATCH|DELETE)\b/i;
export const RE_HEADING_ENDPOINT = /\*\*(GET|POST|PUT|PATCH|DELETE)\*\*\s+`?(\/[\w\-./:{}[\]]+)`?/i;
export const RE_VERB_PATH = /\b(GET|POST|PUT|PATCH|DELETE)\s+`(\/[\w\-./:{}[\]]+)`/i;
export const RE_BARE_API_PATH = /`(\/(?:api|v\d)\/[\w\-./:{}[\]]+)`/;

export type EndpointRef = { path: string; method?: string };

/**
 * Endpoint (path + optional method) referenced by a doc line.
 * Verb-adjacent (`POST /api/x`) wins; then bold-heading pattern; then a bare
 * /api path in backticks with a verb anywhere on the line; then a bare /api
 * path (methodless).
 */
export function extractEndpoint(text: string): EndpointRef | null {
  const vp = text.match(RE_VERB_PATH);
  if (vp?.[1] && vp[2]) return { path: vp[2], method: vp[1].toUpperCase() };
  const heading = text.match(RE_HEADING_ENDPOINT);
  if (heading?.[1] && heading[2]) return { path: heading[2], method: heading[1].toUpperCase() };
  const lineVerb = text.match(RE_VERB);
  const bare = text.match(RE_BARE_API_PATH);
  if (bare?.[1]) {
    return { path: bare[1], method: lineVerb?.[1]?.toUpperCase() };
  }
  const anyPath = text.match(RE_ENDPOINT_ANY);
  if (anyPath?.[1] && lineVerb?.[1]) return { path: anyPath[1], method: lineVerb[1].toUpperCase() };
  return null;
}

// ---- cli ---------------------------------------------------------------

export type CliRef = { kind: "flag" | "command" | "script"; name: string };

/** Normalize an invocation: strip `$ ` / `> ` prompt prefixes. */
export function normalizeCliLine(line: string): string {
  return line.replace(/^\s*[$>]\s*/, "").trim();
}

/**
 * CLI references in an invocation string:
 * - `npm run S` / `yarn S` / `pnpm S` → script S
 * - leading word that is a known script name → script (handled by caller via
 *   scripts set; here we return the base command)
 * - flag tokens (--port, -v) → flag
 * - first word otherwise → command
 */
export function extractCliRefs(invocation: string, scriptNames?: Set<string>): CliRef[] {
  const line = normalizeCliLine(invocation);
  const refs: CliRef[] = [];
  const npmRun = line.match(/^(?:npm|pnpm|yarn(?:\s+run)?)\s+run\s+([\w:@/.-]+)/);
  if (npmRun?.[1]) {
    refs.push({ kind: "script", name: npmRun[1] });
    return refs;
  }
  const bareRun = line.match(/^(?:yarn|pnpm)\s+([\w:@/.-]+)/);
  if (bareRun?.[1] && scriptNames?.has(bareRun[1])) {
    refs.push({ kind: "script", name: bareRun[1] });
    return refs;
  }
  for (const m of line.matchAll(/(?<![\w-])(-{1,2}[\w][\w-]*)/g)) {
    if (m[1]) refs.push({ kind: "flag", name: m[1] });
  }
  const first = line.split(/\s+/)[0];
  if (first && /^[A-Za-z][\w:.-]*$/.test(first) && !first.startsWith("-")) {
    if (scriptNames?.has(first)) {
      refs.push({ kind: "script", name: first });
    } else if (!["npm", "npx", "pnpm", "yarn", "python", "python3", "node", "cd", "echo", "export", "set", "source", "docker", "git", "curl", "pip", "pip3", "make", "go", "cargo"].includes(first)) {
      refs.push({ kind: "command", name: first });
    }
  }
  return refs;
}

export const RE_INLINE_FLAG = /`(-{1,2}[\w][\w-]*)`/g;

// ---- symbols -----------------------------------------------------------

/**
 * Backticked / fenced identifiers, identifier-shaped only.
 */
export const RE_BACKTICK_TOKEN = /`([A-Za-z_$][\w$]*(?:\.[\w$]+)*)`/g;

export function isIdentifierShaped(token: string): boolean {
  if (!/^[A-Za-z_$][\w$]*(\.[\w$]+)*$/.test(token)) return false;
  if (token.length < 3) return false;
  return true;
}

/**
 * Plausible code-symbol token that did NOT resolve against the symbol set —
 * the nomination for the deterministic "symbol referenced, missing" rule.
 * Plain lowercase words (localhost, token, scan) are excluded so random prose
 * backticks don't become fake drifts; camelCase/PascalCase/underscore/dotted
 * shapes pass.
 */
export function isPlausibleMissingSymbol(token: string): boolean {
  if (/^[A-Z][A-Z0-9_]*$/.test(token)) return false; // env-var shaped — covered by the env rule
  if (token.includes(".")) return true; // dotted: MyClass.method / lib.fetchUser
  if (token.includes("_") || token.includes("$")) return true;
  if (/[a-z][A-Z]/.test(token)) return true; // camelCase
  if (/^[A-Z][A-Za-z0-9]*$/.test(token) && token.length >= 4 && /[a-z]/.test(token)) return true; // PascalCase
  return false;
}

/**
 * Resolve a doc identifier against extracted symbol names:
 * exact → dotted leaf → case-insensitive (docs/extraction.md §3.1).
 */
export function symbolMatches(name: string, symbolNames: Set<string>): boolean {
  if (symbolNames.has(name)) return true;
  if (name.includes(".")) {
    const leaf = name.split(".").pop();
    if (leaf && symbolNames.has(leaf)) return true;
    // any dotted part matching counts (MyClass.method where method exists)
    for (const part of name.split(".")) {
      if (part && symbolNames.has(part)) return true;
    }
  }
  const lower = name.toLowerCase();
  for (const s of symbolNames) {
    if (s.toLowerCase() === lower) return true;
  }
  return false;
}

/** Build a fast lookup set from extracted symbols. */
export function symbolNameSet(symbols: CodeSymbol[]): Set<string> {
  const set = new Set<string>();
  for (const s of symbols) {
    set.add(s.name);
    if (s.symbol_type === "route") {
      // routes are named "/api/x GET" — expose the bare path too
      const bare = s.name.split(" ")[0];
      if (bare) set.add(bare);
    }
  }
  return set;
}

// ---- behavior ----------------------------------------------------------

export const BEHAVIOR_KEYWORDS =
  /\b(must|requires?|supports?|defaults?\s+to|by\s+default|only|never|always|no\s+longer|deprecated)\b/i;

/** Split a doc line into sentences, keeping terminal punctuation. */
export function splitSentences(line: string): string[] {
  return line
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
