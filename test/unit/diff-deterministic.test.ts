import { describe, it, expect } from "vitest";
import { runDeterministicPass } from "@/lib/diff/deterministic";
import type { CodeSymbol, DocClaim } from "@/lib/extract/types";

const S = (over: Partial<CodeSymbol> & { symbol_type: CodeSymbol["symbol_type"]; name: string }): CodeSymbol => ({
  path: "src/x.ts",
  line: 1,
  signature_hint: "",
  ...over,
});

const C = (over: Partial<DocClaim> & { claim: string; kind: DocClaim["kind"] }): DocClaim => ({
  doc_path: "README.md",
  doc_line: 42,
  confidence_hint: 0.9,
  ...over,
});

describe("deterministic diff rules (docs/diff-logic.md §5)", () => {
  // Rule 1
  it("rule 1: env documented but never read ⇒ 0.9 env drift", () => {
    const symbols: CodeSymbol[] = [S({ symbol_type: "env_read", name: "USED_VAR" })];
    const claims: DocClaim[] = [
      C({ claim: "Set `MISSING_VAR` in .env", kind: "env" }),
      C({ claim: "Set `USED_VAR` in .env", kind: "env" }),
    ];
    const { drifts } = runDeterministicPass(symbols, claims);
    const envDrifts = drifts.filter((d) => d.category === "env");
    expect(envDrifts).toHaveLength(1);
    expect(envDrifts[0]?.confidence).toBe(0.9);
    expect(envDrifts[0]?.proposed_fix).toContain("MISSING_VAR");
    expect(envDrifts[0]?.proposed_fix).toContain("README.md line 42");
    expect(envDrifts[0]?.doc_path).toBe("README.md");
  });

  // Rule 2
  it("rule 2: endpoint documented with no route ⇒ 0.9 endpoint drift", () => {
    const claims: DocClaim[] = [C({ claim: "`GET /api/v1/scan/list` was legacy.", kind: "endpoint" })];
    const { drifts } = runDeterministicPass([], claims);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]?.category).toBe("endpoint");
    expect(drifts[0]?.confidence).toBe(0.9);
    expect(drifts[0]?.code_reality).toContain("/api/v1/scan/list");
  });

  // Rule 3
  it("rule 3: endpoint exists but wrong verb ⇒ 0.8 drift with code_path cited", () => {
    const symbols: CodeSymbol[] = [
      S({ symbol_type: "route", name: "/api/scan/run", path: "app/api/scan/run/route.ts", line: 1 }),
      S({ symbol_type: "route", name: "/api/scan/run GET", path: "app/api/scan/run/route.ts", line: 2 }),
    ];
    const claims: DocClaim[] = [C({ claim: "`POST /api/scan/run` triggers a scan.", kind: "endpoint" })];
    const { drifts } = runDeterministicPass(symbols, claims);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]?.confidence).toBe(0.8);
    expect(drifts[0]?.code_path).toBe("app/api/scan/run/route.ts");
    expect(drifts[0]?.code_line).toBe(2);
  });

  it("negative: endpoint with matching path AND method produces no drift", () => {
    const symbols: CodeSymbol[] = [
      S({ symbol_type: "route", name: "/api/scan/run POST", path: "app/api/scan/run/route.ts", line: 2 }),
    ];
    const claims: DocClaim[] = [C({ claim: "`POST /api/scan/run` triggers a scan.", kind: "endpoint" })];
    expect(runDeterministicPass(symbols, claims).drifts).toHaveLength(0);
  });

  // Rule 4
  it("rule 4: symbol referenced but missing ⇒ 0.85 symbol drift", () => {
    const symbols: CodeSymbol[] = [S({ symbol_type: "function", name: "fetchUser" })];
    const claims: DocClaim[] = [
      C({ claim: "cleanupStaleSessions", kind: "symbol" }),
      C({ claim: "fetchUser", kind: "symbol" }),
    ];
    const { drifts } = runDeterministicPass(symbols, claims);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]?.category).toBe("symbol");
    expect(drifts[0]?.confidence).toBe(0.85);
    expect(drifts[0]?.doc_claim).toBe("cleanupStaleSessions");
  });

  it("rule 4 negative: dotted leaf + case-insensitive matches count as present", () => {
    const caseInsensitive: CodeSymbol[] = [S({ symbol_type: "function", name: "fetchuser" })];
    expect(runDeterministicPass(caseInsensitive, [C({ claim: "FetchUser", kind: "symbol" })]).drifts).toHaveLength(0);
    const dottedLeaf: CodeSymbol[] = [
      S({ symbol_type: "class", name: "AuthService" }),
      S({ symbol_type: "function", name: "verify" }),
    ];
    expect(runDeterministicPass(dottedLeaf, [C({ claim: "AuthService.verify", kind: "symbol" })]).drifts).toHaveLength(0);
  });

  // Rule 5
  it("rule 5: CLI flag documented but not registered ⇒ 0.85 cli drift", () => {
    const symbols: CodeSymbol[] = [S({ symbol_type: "cli_flag", name: "--port" })];
    const claims: DocClaim[] = [
      C({ claim: "--dry-run", kind: "cli", confidence_hint: 0.8 }),
      C({ claim: "--port", kind: "cli", confidence_hint: 0.8 }),
    ];
    const { drifts } = runDeterministicPass(symbols, claims);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]?.confidence).toBe(0.85);
    expect(drifts[0]?.proposed_fix).toContain("--dry-run");
  });

  // Rule 6
  it("rule 6: npm run script missing ⇒ 0.9 cli drift", () => {
    const symbols: CodeSymbol[] = [S({ symbol_type: "script", name: "dev" })];
    const claims: DocClaim[] = [
      C({ claim: "npm run deploy", kind: "cli", confidence_hint: 0.8 }),
      C({ claim: "npm run dev", kind: "cli", confidence_hint: 0.8 }),
    ];
    const { drifts } = runDeterministicPass(symbols, claims);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]?.confidence).toBe(0.9);
    expect(drifts[0]?.proposed_fix).toContain("npm run deploy");
  });

  it("behavior claims are never deterministically drift-able — counted as pending", () => {
    const claims: DocClaim[] = [
      C({ claim: "The dashboard supports per-repo thresholds.", kind: "behavior", confidence_hint: 0.4 }),
    ];
    const { drifts, behaviorPending } = runDeterministicPass([], claims);
    expect(drifts).toHaveLength(0);
    expect(behaviorPending).toBe(1);
  });

  it("dedupes repeated claims of the same fact", () => {
    const claims: DocClaim[] = [
      C({ claim: "Set `MISSING_VAR` in .env", kind: "env", doc_line: 9 }),
      C({ claim: "Set `MISSING_VAR` in .env", kind: "env", doc_line: 9 }),
    ];
    const { drifts } = runDeterministicPass([], claims);
    expect(drifts).toHaveLength(1);
  });
});
