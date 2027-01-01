import { describe, it, expect, beforeEach } from "vitest";
import { ExtractCollector } from "@/lib/extract/caps";
import { extractJavascriptSymbols, routeFromPagePath, routeFromApiPath, routeFromPagesPath } from "@/lib/extract/symbols/javascript";

const collector = () => new ExtractCollector(Date.now() + 60_000);

function symbolsOf(source: string, path = "src/x.ts"): Array<{ type: string; name: string; line: number; hint: string }> {
  const c = collector();
  extractJavascriptSymbols(path, source, c);
  return c.symbols.map((s) => ({ type: s.symbol_type, name: s.name, line: s.line, hint: s.signature_hint }));
}

function find(sym: Array<{ type: string; name: string; hint?: string }>, type: string, name: string) {
  return sym.find((s) => s.type === type && s.name === name);
}

describe("JS/TS symbol extractor (docs/extraction.md §2.2)", () => {
  beforeEach(() => collector);

  it("captures function declarations, async functions, and arrow/fn-expr consts", () => {
    const src = [
      "function plain() {}",
      "async function later() {}",
      "export function exportedFn() {}",
      "const handler = (a, b) => a + b;",
      "const asyncHandler = async (req) => req;",
      "const legacy = function () {}",
    ].join("\n");
    const syms = symbolsOf(src);
    expect(find(syms, "function", "plain")).toBeDefined();
    expect(find(syms, "function", "later")).toBeDefined();
    expect(find(syms, "function", "exportedFn")?.hint).toContain("exported");
    expect(find(syms, "function", "handler")).toBeDefined();
    expect(find(syms, "function", "asyncHandler")).toBeDefined();
    expect(find(syms, "function", "legacy")).toBeDefined();
  });

  it("captures classes", () => {
    const syms = symbolsOf("class Foo {}\nexport class Bar {}\nabstract class Baz {}");
    expect(find(syms, "class", "Foo")).toBeDefined();
    expect(find(syms, "class", "Bar")).toBeDefined();
    expect(find(syms, "class", "Baz")).toBeDefined();
  });

  it("captures named export lists and export default, deduped against functions", () => {
    const src = ["function real() {}", "export { real, helper };", "export const helper = 1;"].join("\n");
    const c = collector();
    extractJavascriptSymbols("src/x.ts", src, c);
    expect(find(c.symbols.map((s) => ({ type: s.symbol_type, name: s.name })), "export", "helper")).toBeDefined();
    // exported function stays one row, flagged in signature_hint
    const real = c.symbols.filter((s) => s.name === "real");
    expect(real).toHaveLength(1);
    expect(real[0]?.symbol_type).toBe("function");
    expect(real[0]?.signature_hint).toContain("exported");
  });

  it("captures env reads as names only — never the value side", () => {
    const src = [
      "const a = process.env.DATABASE_URL;",
      "const b = process.env['SESSION_SECRET'];",
      "const c = import.meta.env.VITE_MODE;",
      "process.env.OVERRIDE = 'should-not-capture-value';",
    ].join("\n");
    const syms = symbolsOf(src);
    expect(find(syms, "env_read", "DATABASE_URL")).toBeDefined();
    expect(find(syms, "env_read", "SESSION_SECRET")).toBeDefined();
    expect(find(syms, "env_read", "VITE_MODE")).toBeDefined();
    expect(find(syms, "env_read", "OVERRIDE")).toBeDefined();
    // the value never lands in a signature_hint
    const hints = JSON.stringify(syms);
    expect(hints).not.toContain("should-not-capture-value");
  });

  it("derives App Router page routes from path segments, dynamic segments kept", () => {
    expect(routeFromPagePath("app/page.tsx")).toBe("/");
    expect(routeFromPagePath("app/dashboard/page.tsx")).toBe("/dashboard");
    expect(routeFromPagePath("app/dashboard/repos/[id]/page.tsx")).toBe("/dashboard/repos/[id]");
    expect(routeFromPagePath("app/(marketing)/pricing/page.tsx")).toBe("/pricing");
    const syms = symbolsOf("export default function P() {}", "app/dashboard/page.tsx");
    expect(find(syms, "route", "/dashboard")).toBeDefined();
  });

  it("derives API routes with HTTP method handlers as separate symbols", () => {
    const src = [
      "export async function GET() {}",
      "export async function POST() {}",
      "export const PUT = async () => {};",
    ].join("\n");
    const c = collector();
    extractJavascriptSymbols("app/api/scan/run/route.ts", src, c);
    const syms = c.symbols.map((s) => ({ type: s.symbol_type, name: s.name }));
    expect(routeFromApiPath("app/api/scan/run/route.ts")).toBe("/api/scan/run");
    expect(find(syms, "route", "/api/scan/run")).toBeDefined();
    expect(find(syms, "route", "/api/scan/run POST")).toBeDefined();
    expect(find(syms, "route", "/api/scan/run GET")).toBeDefined();
    expect(find(syms, "route", "/api/scan/run PUT")).toBeDefined();
  });

  it("derives pages-router routes", () => {
    expect(routeFromPagesPath("pages/api/health.ts")).toBe("/api/health");
    expect(routeFromPagesPath("pages/index.tsx")).toBe("/");
    expect(routeFromPagesPath("pages/about.tsx")).toBe("/about");
  });

  it("captures drizzle table definitions with the SQL name in the hint", () => {
    const src = [
      'export const users = sqliteTable("users", {});',
      'const accounts = pgTable("accounts", {});',
    ].join("\n");
    const syms = symbolsOf(src, "src/db/schema.ts");
    const users = find(syms, "db_table", "users");
    expect(users).toBeDefined();
    expect(users?.hint).toContain("users");
    expect(find(syms, "db_table", "accounts")).toBeDefined();
  });

  it("dedupes on (symbol_type, name, path) via the collector ordering pipeline", async () => {
    const { dedupeSymbols } = await import("@/lib/extract/caps");
    const rows = [
      { symbol_type: "function" as const, name: "a", path: "p", line: 1, signature_hint: "" },
      { symbol_type: "function" as const, name: "a", path: "p", line: 2, signature_hint: "" },
    ];
    expect(dedupeSymbols(rows)).toHaveLength(1);
  });
});
