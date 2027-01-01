import { describe, it, expect } from "vitest";
import { buildPrBody, applyLineFix } from "@/lib/pr/engine";
import { sanitizeMarkdown, allowOwnerMentions } from "@/lib/pr/sanitize";
import type { Drift } from "@/lib/db/schema";

const drift = (over: Partial<Drift>): Drift => ({
  id: "D1",
  scanId: "S1",
  docPath: "README.md",
  docLine: 42,
  codePath: null,
  codeLine: null,
  category: "env",
  claim: "Set WEBHOOK_SECRET in .env",
  codeReality: "No `WEBHOOK_SECRET` env read exists.",
  confidence: 0.95,
  proposedFix: "Remove the `WEBHOOK_SECRET` mention.",
  prUrl: null,
  prNumber: null,
  status: "open",
  createdAt: 1,
  ...over,
});

describe("PR body builder (docs/pr-engine.md §4)", () => {
  it("lists every drift with claim, doc location, category, and confidence", () => {
    const body = buildPrBody(2, [
      { drift: drift({}), path: "README.md" },
      { drift: drift({ claim: "POST /api/v2/scan", docPath: "docs/api.md", docLine: 8, category: "endpoint", confidence: 0.9 }), path: "docs/api.md" },
    ], "main");
    expect(body).toContain("DocuDrift found **2 documentation drifts**");
    expect(body).toContain("| \"Set WEBHOOK_SECRET in .env\" | README.md:42 | env | 0.95 |");
    expect(body).toContain("| \"POST /api/v2/scan\" | docs/api.md:8 | endpoint | 0.90 |");
    expect(body).toContain("**Evidence**");
    expect(body).toContain("confidence 0.95");
    expect(body).toContain("never auto-merges");
    expect(body).toContain("`main`");
  });

  it("evidence lines cite code_path:code_line when a symbol resolved", () => {
    const body = buildPrBody(1, [
      { drift: drift({ codePath: "app/api/x/route.ts", codeLine: 4 }), path: "README.md" },
    ], "main");
    expect(body).toContain("`app/api/x/route.ts:4`");
  });

  it("never auto-merge wording is present (invariant surfaced to reviewers)", () => {
    const body = buildPrBody(1, [{ drift: drift({}), path: "README.md" }], "main");
    expect(body.toLowerCase()).toContain("never auto-merges");
    expect(body.toLowerCase()).not.toContain("auto-merge this");
  });

  it("applyLineFix replaces the 1-based line with the fix text", () => {
    const content = "line one\nline two\nline three";
    expect(applyLineFix(content, 2, "replaced")).toBe("line one\nreplaced\nline three");
    expect(applyLineFix(content, 0, "nope")).toBe(content);
    expect(applyLineFix(content, 99, "nope")).toBe(content);
    expect(applyLineFix(content, 3, "multi\nline")).toBe("line one\nline two\nmulti\nline");
  });
});

describe("markdown sanitization (docs/security.md §5.2)", () => {
  it("strips raw HTML tags and inline event handlers", () => {
    expect(sanitizeMarkdown('<script>alert(1)</script>safe')).toBe("safe");
    expect(sanitizeMarkdown('<img src=x onerror=alert(1)>text')).not.toContain("<img");
    expect(sanitizeMarkdown('<iframe src="https://evil"></iframe>ok')).toBe("ok");
    expect(sanitizeMarkdown('hello <b onclick="x()">world</b>')).not.toContain("onclick");
  });

  it("strips javascript:/data: link schemes", () => {
    expect(sanitizeMarkdown("[click](javascript:alert(1))")).toContain("blocked");
    expect(sanitizeMarkdown("[click](data:text/html,evil)")).toContain("blocked");
    expect(sanitizeMarkdown("jump javascript:alert(1)")).not.toContain("javascript:");
  });

  it("neutralizes @mentions (no stranger pings), owner restored upstream", () => {
    const sanitized = sanitizeMarkdown("cc @someuser and @org/team");
    expect(sanitized).not.toContain("@someuser");
    const restored = allowOwnerMentions(sanitized, "someuser");
    expect(restored).toContain("@someuser");
  });

  it("caps heading depth at ### and collapses >3 newlines", () => {
    expect(sanitizeMarkdown("#### deep")).toBe("### deep");
    expect(sanitizeMarkdown("##### deeper")).toBe("### deeper");
    expect(sanitizeMarkdown("a\n\n\n\n\n\nb")).not.toMatch(/\n{4,}/);
  });

  it("caps length at 4000 chars and strips secrets as the final pass", () => {
    expect(sanitizeMarkdown("x".repeat(5000))).toHaveLength(4000);
    expect(sanitizeMarkdown("key is AKIAIOSFODNN7EXAMPLE here")).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(sanitizeMarkdown("libsql://db.turso.io?authToken=supersecrettokenvalue")).toContain("[REDACTED]");
  });
});
