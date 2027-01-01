import type { CodeSymbol, DocClaim } from "./types";

/**
 * Caps enforcement (docs/extraction.md §1). Every extractor appends through
 * these collectors; the deadline is checked between files so a slow walk
 * aborts cleanly and the scan proceeds with what exists (partial persistence).
 */

export const MAX_SYMBOLS = 3000;
export const MAX_CLAIMS = 2000;
export const SCAN_DEADLINE_MS = 90_000;

export class ExtractCollector {
  readonly symbols: CodeSymbol[] = [];
  readonly claims: DocClaim[] = [];
  truncatedSymbols = false;
  truncatedClaims = false;
  hitDeadline = false;

  constructor(private readonly deadline: number, private readonly now: () => number = Date.now) {}

  outOfTime(): boolean {
    return this.now() >= this.deadline;
  }

  addSymbol(s: CodeSymbol): boolean {
    if (this.symbols.length >= MAX_SYMBOLS) {
      this.truncatedSymbols = true;
      return false;
    }
    this.symbols.push(s);
    return true;
  }

  addClaim(c: DocClaim): boolean {
    if (this.claims.length >= MAX_CLAIMS) {
      this.truncatedClaims = true;
      return false;
    }
    this.claims.push(c);
    return true;
  }
}

/**
 * Ordering for the LLM payload: routes → env → tables → exports →
 * functions/classes → cli → scripts, so truncation under the 3000 cap drops
 * the least useful rows first (docs/extraction.md §2.5).
 */
const SYMBOL_ORDER: Record<CodeSymbol["symbol_type"], number> = {
  route: 0,
  env_read: 1,
  db_table: 2,
  export: 3,
  function: 4,
  class: 4,
  cli_flag: 5,
  script: 6,
};

export function sortSymbolsForPayload(symbols: CodeSymbol[]): CodeSymbol[] {
  return [...symbols].sort((a, b) => {
    const oa = SYMBOL_ORDER[a.symbol_type] ?? 9;
    const ob = SYMBOL_ORDER[b.symbol_type] ?? 9;
    if (oa !== ob) return oa - ob;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.line - b.line;
  });
}

/** Dedup on (symbol_type, name, path) — docs/extraction.md §2.5. */
export function dedupeSymbols(symbols: CodeSymbol[]): CodeSymbol[] {
  const seen = new Set<string>();
  const out: CodeSymbol[] = [];
  for (const s of symbols) {
    const key = `${s.symbol_type}\u0000${s.name}\u0000${s.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export function truncateClaimsForPayload(claims: DocClaim[]): { claims: DocClaim[]; truncated: boolean } {
  if (claims.length <= MAX_CLAIMS) return { claims, truncated: false };
  // doc order truncation (docs/extraction.md §1) — keep the first MAX_CLAIMS.
  return { claims: claims.slice(0, MAX_CLAIMS), truncated: true };
}
