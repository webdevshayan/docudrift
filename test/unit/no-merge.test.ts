import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Grep-able invariants (docs/pr-engine.md §1 / release-plan v0.4):
 * 1. No merge call anywhere in the codebase — DocuDrift NEVER auto-merges.
 * 2. Every GitHub client call is pinned to api.github.com — no other host.
 */
describe("codebase invariants", () => {
  it("no merge API call exists in src/ (never auto-merge)", () => {
    const paths = collectSrcFiles();
    expect(paths.length).toBeGreaterThan(10);
    for (const file of paths) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} must not call merges`).not.toMatch(/\.merge\s*\(/);
      expect(content, `${file} must not reference the merge pull endpoint`).not.toContain("/merge");
    }
  });

  it("github client base URL is a module constant (docs/security.md §3)", () => {
    const clientSrc = readFileSync(new URL("../../src/lib/github/client.ts", import.meta.url), "utf8");
    expect(clientSrc).toContain('GITHUB_API_BASE = "https://api.github.com"');
    // no user-controlled base URL anywhere
    expect(clientSrc).not.toMatch(/baseUrl\s*=\s*(?!['"`])/);
  });
});

function collectSrcFiles(): string[] {
  const root = join(import.meta.dirname, "../../src");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(name)) out.push(full);
    }
  };
  walk(root);
  return out;
}
