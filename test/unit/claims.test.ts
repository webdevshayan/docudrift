import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { ExtractCollector } from "@/lib/extract/caps";
import { extractClaims, selectDocFiles } from "@/lib/extract/claims";
import type { CodeSymbol } from "@/lib/extract/types";
import type { RepoFile } from "@/lib/github/tarball";

const fixtureDir = join(import.meta.dirname, "../fixtures/repos/drift-app");

function loadFixture(): RepoFile[] {
  const files: RepoFile[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(fixtureDir, rel)).sort()) {
      const sub = rel ? `${rel}/${name}` : name;
      const st = statSync(join(fixtureDir, sub));
      if (st.isDirectory()) walk(sub);
      else files.push({ path: sub, bytes: new Uint8Array(readFileSync(join(fixtureDir, sub))) });
    }
  };
  walk("");
  return files;
}

const SYMBOLS: CodeSymbol[] = [
  { symbol_type: "function", name: "fetchUser", path: "src/lib/auth.ts", line: 5, signature_hint: "" },
  { symbol_type: "function", name: "validateToken", path: "src/lib/auth.ts", line: 10, signature_hint: "" },
  { symbol_type: "class", name: "AuthService", path: "src/lib/auth.ts", line: 15, signature_hint: "" },
  { symbol_type: "env_read", name: "SESSION_SECRET", path: "src/lib/auth.ts", line: 7, signature_hint: "" },
  { symbol_type: "route", name: "/api/scan/run", path: "app/api/scan/run/route.ts", line: 1, signature_hint: "" },
  { symbol_type: "route", name: "/api/scan/run POST", path: "app/api/scan/run/route.ts", line: 2, signature_hint: "" },
  { symbol_type: "cli_flag", name: "--port", path: "src/cli.ts", line: 4, signature_hint: "" },
  { symbol_type: "cli_flag", name: "--verbose", path: "src/cli.ts", line: 5, signature_hint: "" },
  { symbol_type: "script", name: "dev", path: "package.json", line: 1, signature_hint: "next dev" },
];

describe("claim extractor (docs/extraction.md §3)", () => {
  it("selects README.md + the docs/ markdown tree only", () => {
    const files: RepoFile[] = [
      { path: "README.md", bytes: new Uint8Array() },
      { path: "docs/guide.md", bytes: new Uint8Array() },
      { path: "docs/deep/nested.mdx", bytes: new Uint8Array() },
      { path: "src/index.ts", bytes: new Uint8Array() },
      { path: "CONTRIBUTING.md", bytes: new Uint8Array() },
      { path: "vendor/docs/auto.md", bytes: new Uint8Array() },
    ];
    const picked = selectDocFiles(files);
    expect(picked.map((f) => f.path)).toEqual(["README.md", "docs/guide.md", "docs/deep/nested.mdx"]);
  });

  it("fixture README yields the exact planted (kind, doc_path, doc_line) tuples", () => {
    const files = loadFixture().filter((f) => f.path === "README.md");
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims(files, SYMBOLS, c);
    const claims = c.claims.map((cl) => ({ kind: cl.kind, line: cl.doc_line, path: cl.doc_path, text: cl.claim }));

    // env claim on the MISSING_ENV_VAR setup line (setup context ⇒ hint 0.9)
    const envClaims = claims.filter((x) => x.kind === "env");
    expect(envClaims.some((x) => x.line === 9 && x.text.includes("MISSING_ENV_VAR"))).toBe(true);
    expect(envClaims.find((x) => x.line === 9)?.path).toBe("README.md");

    // symbol claims: exact matches present, missing-symbol nomination present
    const symbolClaims = claims.filter((x) => x.kind === "symbol");
    expect(symbolClaims.find((x) => x.text === "fetchUser")).toBeDefined();
    expect(symbolClaims.find((x) => x.text === "validateToken")).toBeDefined();
    expect(symbolClaims.find((x) => x.text === "cleanupStaleSessions")).toBeDefined(); // missing in code

    // endpoint claims: verb path present
    const endpointClaims = claims.filter((x) => x.kind === "endpoint");
    expect(endpointClaims.some((x) => x.text.includes("POST /api/scan/run"))).toBe(true);
    expect(endpointClaims.some((x) => x.text.includes("/api/v1/scan/list"))).toBe(true);

    // cli claims: npm run deploy (missing script), inline flag --dry-run (missing)
    const cliClaims = claims.filter((x) => x.kind === "cli");
    expect(cliClaims.some((x) => x.text.includes("npm run deploy"))).toBe(true);
    expect(cliClaims.some((x) => x.text === "--dry-run")).toBe(true);

    // behavior claims: nominated sentences
    const behaviorClaims = claims.filter((x) => x.kind === "behavior");
    expect(behaviorClaims.length).toBeGreaterThanOrEqual(1);
    expect(behaviorClaims.some((x) => x.text.includes("never auto-merges"))).toBe(true);
  });

  it("confidence hints follow docs/extraction.md §3.1", () => {
    const files = loadFixture().filter((f) => f.path === "README.md");
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims(files, SYMBOLS, c);
    const claims = c.claims;

    // env in a setup section ("Create a `.env`") ⇒ 0.9
    const env = claims.find((x) => x.kind === "env");
    expect(env?.confidence_hint).toBe(0.9);
    // endpoint with verb ⇒ 0.9
    const endpoint = claims.find((x) => x.kind === "endpoint" && x.claim.includes("POST /api/scan/run"));
    expect(endpoint?.confidence_hint).toBe(0.9);
    // behavior ⇒ 0.4
    const behavior = claims.find((x) => x.kind === "behavior");
    expect(behavior?.confidence_hint).toBe(0.4);
    // exact backtick symbol ⇒ 0.9
    const symbol = claims.find((x) => x.kind === "symbol" && x.claim === "fetchUser");
    expect(symbol?.confidence_hint).toBe(0.9);
    // inline flag ⇒ 0.8
    const cli = claims.find((x) => x.kind === "cli" && x.claim === "--dry-run");
    expect(cli?.confidence_hint).toBe(0.8);
  });

  it("bash fence lines become CLI claims; ts fence identifiers become symbol usage claims", () => {
    const md = [
      "# Title",
      "",
      "```bash",
      "$ npm run nonexistent-script",
      "```",
      "",
      "```ts",
      "const x = fetchUser(1);",
      "```",
      "",
      "`plainlowerword` stays unclaimed.",
    ].join("\n");
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims([{ path: "docs/x.md", bytes: new TextEncoder().encode(md) }], SYMBOLS, c);
    const cli = c.claims.find((x) => x.kind === "cli");
    expect(cli?.claim).toBe("npm run nonexistent-script");
    const usage = c.claims.find((x) => x.kind === "symbol" && x.claim === "fetchUser");
    expect(usage).toBeDefined();
    // plain lowercase backticked word without underscore/camel shape is not
    // nominated as a missing symbol
    expect(c.claims.find((x) => x.claim === "plainlowerword")).toBeUndefined();
  });

  it("claim text is normalized (collapsed whitespace, ≤200 chars)", () => {
    const md = "Set    `LONG_ENV_NAME_HERE`     with   lots   of   spaces  and  padding text to normalize down.";
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims([{ path: "README.md", bytes: new TextEncoder().encode(md) }], SYMBOLS, c);
    for (const cl of c.claims) {
      expect(cl.claim).not.toMatch(/\s{2,}/);
      expect(cl.claim.length).toBeLessThanOrEqual(200);
    }
  });

  it("caps claims at 2000 with truncatedClaims set (docs/extraction.md §1)", () => {
    const md = Array.from({ length: 2200 }, (_, i) => `Line ${i} mentions MISSING_ENV_${i} for setup.`).join("\n");
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims([{ path: "README.md", bytes: new TextEncoder().encode(md) }], SYMBOLS, c);
    expect(c.claims).toHaveLength(2000);
    expect(c.truncatedClaims).toBe(true);
  });

  it("stopword env tokens are skipped unless the code reads them", () => {
    const md = "The JSON and HTTP and README tokens are stopwords. TODO NOTE URL.";
    const c = new ExtractCollector(Date.now() + 60_000);
    extractClaims([{ path: "README.md", bytes: new TextEncoder().encode(md) }], SYMBOLS, c);
    expect(c.claims.filter((x) => x.kind === "env")).toHaveLength(0);
    // but a stopword that the code actually reads still becomes a claim
    const c2 = new ExtractCollector(Date.now() + 60_000);
    const symbols: CodeSymbol[] = [
      ...SYMBOLS,
      { symbol_type: "env_read", name: "JSON", path: "x.ts", line: 1, signature_hint: "" },
    ];
    extractClaims(
      [{ path: "README.md", bytes: new TextEncoder().encode("The JSON token is read.") }],
      symbols,
      c2,
    );
    expect(c2.claims.filter((x) => x.kind === "env").length).toBeGreaterThan(0);
  });

  it("aborts cleanly at the scan deadline (docs/extraction.md §1)", () => {
    let tick = 0;
    const c = new ExtractCollector(10_000, () => {
      tick += 1;
      return tick > 3 ? 10_000 : 0; // deadline passes after 3 time checks
    });
    const md = Array.from({ length: 50 }, (_, i) => `Env MISSING_${i} here.`).join("\n");
    extractClaims([{ path: "README.md", bytes: new TextEncoder().encode(md) }], SYMBOLS, c);
    expect(c.outOfTime()).toBe(true);
    expect(c.claims.length).toBeLessThan(50);
    expect(c.claims.length).toBeGreaterThan(0); // deadline-aware, not empty
  });
});
