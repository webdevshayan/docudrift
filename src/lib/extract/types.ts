/**
 * Shared extraction types (docs/extraction.md §0 / docs/data-model.md).
 */

export type SymbolType =
  | "function"
  | "class"
  | "export"
  | "env_read"
  | "route"
  | "db_table"
  | "cli_flag"
  | "script";

export type CodeSymbol = {
  symbol_type: SymbolType;
  /** canonical identifier, e.g. "fetchUser", "DB_URL", "/api/scan/run GET" */
  name: string;
  /** repo-relative, e.g. "src/lib/auth.ts" */
  path: string;
  /** 1-based */
  line: number;
  /** ≤120 chars: params/args glimpse, not a code dump */
  signature_hint: string;
};

export type ClaimKind = "env" | "endpoint" | "symbol" | "cli" | "behavior";

export type DocClaim = {
  /** normalized claim text, ≤200 chars */
  claim: string;
  /** repo-relative, e.g. "README.md" */
  doc_path: string;
  /** 1-based line the claim was found on */
  doc_line: number;
  kind: ClaimKind;
  /** 0..1 extractor-side confidence the match is a real claim */
  confidence_hint: number;
};

export type DriftCategory = "env" | "endpoint" | "symbol" | "cli" | "behavior";

export type DriftCandidate = {
  doc_claim: string;
  code_reality: string;
  confidence: number;
  proposed_fix: string;
  category: DriftCategory;
  /** filled when a code symbol resolved (deterministic rules always know it) */
  doc_path?: string;
  doc_line?: number;
  code_path?: string;
  code_line?: number;
  /** which pass produced it */
  source: "deterministic" | "llm";
};
