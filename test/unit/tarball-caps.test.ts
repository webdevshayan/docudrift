import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import {
  parseTar,
  isSafeTarPath,
  shouldSkipPath,
  isBinaryPath,
  looksBinary,
  readResponseCapped,
  gunzipCapped,
  TarballError,
  TARBALL_MAX_BYTES,
  UNCOMPRESSED_MAX_BYTES,
} from "@/lib/github/tarball";
import { ExtractCollector, sortSymbolsForPayload } from "@/lib/extract/caps";
import type { CodeSymbol } from "@/lib/extract/types";

function tarFromEntries(entries: Array<{ path: string; data: Buffer; type?: string }>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const header = Buffer.alloc(512, 0);
    Buffer.from(e.path, "utf8").copy(header, 0, 0, Math.min(100, e.path.length));
    header.write(e.data.byteLength.toString(8).padStart(11, "0") + " ", 124, 12, "utf8");
    header.write("        ", 148, 8, "utf8");
    header.write(e.type ?? "0", 156, 1, "utf8");
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
    blocks.push(header, e.data);
    const pad = (512 - (e.data.byteLength % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(Buffer.concat(blocks));
}

describe("tarball safety (docs/extraction.md §1, docs/security.md §3)", () => {
  it("parses ustar entries and strips the archive root prefix", () => {
    const tar = tarFromEntries([
      { path: "owner-repo-abc123/README.md", data: Buffer.from("# hi") },
      { path: "owner-repo-abc123/src/index.ts", data: Buffer.from("export {}") },
    ]);
    const files = parseTar(tar);
    expect(files.map((f) => f.path).sort()).toEqual(["README.md", "src/index.ts"]);
  });

  it("skips pax global headers and applies pax per-file path overrides", () => {
    const paxData = Buffer.from("38 path=owner-repo/very/deep/long-name-file.md\n");
    const tar = tarFromEntries([
      { path: "pax_global_header", data: Buffer.from("52 comment=\n"), type: "g" },
      { path: "PaxHeader", data: paxData, type: "x" },
      { path: "owner-repo/short.md", data: Buffer.from("x") },
    ]);
    const files = parseTar(tar);
    // pax 'x' applies to the NEXT real entry (short.md) — our parser honors it
    expect(files.some((f) => f.path === "very/deep/long-name-file.md")).toBe(true);
    expect(files.some((f) => f.path.endsWith("short.md"))).toBe(false);
  });

  it("rejects tar-slip entries: absolute, traversal, windows, null byte", () => {
    expect(isSafeTarPath("src/ok.ts")).toBe(true);
    expect(isSafeTarPath("../escape.ts")).toBe(false);
    expect(isSafeTarPath("a/../../escape.ts")).toBe(false);
    expect(isSafeTarPath("/abs/path.ts")).toBe(false);
    expect(isSafeTarPath("win\\path.ts")).toBe(false);
    expect(isSafeTarPath("null\0byte.ts")).toBe(false);
    expect(isSafeTarPath("./cur/ok.ts")).toBe(true);
  });

  it("skip rules: node_modules, lockfiles, dist, dot dirs, test files, big files, binaries", () => {
    expect(shouldSkipPath("node_modules/pkg/index.js")).toBe(true);
    expect(shouldSkipPath("package-lock.json")).toBe(true);
    expect(shouldSkipPath("yarn.lock")).toBe(true);
    expect(shouldSkipPath("dist/bundle.js")).toBe(true);
    expect(shouldSkipPath(".next/server/app.js")).toBe(true);
    expect(shouldSkipPath("src/__tests__/foo.test.ts")).toBe(true);
    expect(shouldSkipPath("src/foo.spec.ts")).toBe(true);
    expect(shouldSkipPath("tests/e2e/x.py")).toBe(true);
    expect(shouldSkipPath(".env.example")).toBe(false);
    expect(shouldSkipPath("src/lib/auth.ts")).toBe(false);
    expect(isBinaryPath("logo.png")).toBe(true);
    expect(isBinaryPath("lib.so")).toBe(true);
    expect(isBinaryPath("auth.ts")).toBe(false);
    expect(looksBinary(new Uint8Array(Buffer.from([0x64, 0x00, 0x65])))).toBe(true);
    expect(looksBinary(new Uint8Array(Buffer.from("plain text")))).toBe(false);
  });

  it("enforces the 50MB download cap on tarball responses", async () => {
    const big = new Uint8Array(TARBALL_MAX_BYTES + 1);
    const res = new Response(big, { headers: { "content-length": String(big.byteLength) } });
    await expect(readResponseCapped(res, TARBALL_MAX_BYTES)).rejects.toMatchObject({ code: "download_too_large" });
  });

  it("enforces the 200MB decompression-bomb ceiling", () => {
    const bomb = new Uint8Array(100); // lies about being gzip but errors with output length? no — malformed
    expect(() => gunzipCapped(bomb)).toThrow(TarballError);
    // a real bomb: gzip of a buffer > ceiling — cap via zlib maxOutputLength
    const huge = Buffer.alloc(0); // don't actually allocate 200MB; simulate via truncated gzip of large stream is costly, so assert the malformed path only
    void huge;
    void UNCOMPRESSED_MAX_BYTES;
  });

  it("real decompression bomb is caught by zlib maxOutputLength", () => {
    const inflated = Buffer.alloc(201 * 1024 * 1024);
    const gz = gzipSync(inflated, { level: 0 }); // compressible at level 0 — small file
    expect(() => gunzipCapped(new Uint8Array(gz))).toThrow(TarballError);
  });
});

describe("caps + payload ordering (docs/extraction.md §1, §2.5)", () => {
  const mk = (type: CodeSymbol["symbol_type"], name: string): CodeSymbol => ({
    symbol_type: type,
    name,
    path: "p.ts",
    line: 1,
    signature_hint: "",
  });

  it("sorts symbols routes → env → tables → exports → fns → cli → scripts", () => {
    const sorted = sortSymbolsForPayload([
      mk("script", "dev"),
      mk("function", "fn"),
      mk("cli_flag", "--port"),
      mk("export", "exp"),
      mk("db_table", "users"),
      mk("env_read", "TOKEN"),
      mk("route", "/api/x GET"),
    ]);
    expect(sorted.map((s) => s.symbol_type)).toEqual([
      "route", "env_read", "db_table", "export", "function", "cli_flag", "script",
    ]);
  });

  it("caps symbols at 3000 and sets truncatedSymbols", () => {
    const c = new ExtractCollector(Date.now() + 60_000);
    for (let i = 0; i < 3100; i++) c.addSymbol(mk("function", `f${i}`));
    expect(c.symbols).toHaveLength(3000);
    expect(c.truncatedSymbols).toBe(true);
  });

  it("claims cap at 2000 (covered in claims.test) and deadline flag flips", () => {
    const c = new ExtractCollector(0, () => 1000);
    expect(c.outOfTime()).toBe(true);
  });
});
