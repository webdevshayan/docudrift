import { describe, it, expect } from "vitest";
import { sanitizeDocPath } from "@/lib/pr/sanitize";

/**
 * Path sanitization matrix (docs/security.md §5.1): doc_path must resolve
 * INSIDE the repo root, be repo-relative, and be markdown — before ANY PR
 * write. Rejected ⇒ drift stays status='open' without a PR.
 */
describe("doc_path traversal guard — full matrix", () => {
  const ok = (p: string) => expect(sanitizeDocPath(p)).toMatchObject({ ok: true });
  const rejected = (p: string, reason = "path_traversal") =>
    expect(sanitizeDocPath(p)).toMatchObject({ ok: false, reason });

  it("accepts repo-relative markdown paths", () => {
    ok("README.md");
    ok("docs/api.md");
    ok("docs/guide/setup.mdx");
    ok("./docs/api.md"); // normalizes
  });

  it("rejects ../ traversal", () => {
    rejected("../README.md");
    rejected("docs/../../escape.md");
    rejected("..\\windows.md");
  });

  it("rejects absolute paths (posix and windows)", () => {
    rejected("/etc/passwd.md");
    rejected("C:\\docs\\readme.md");
  });

  it("rejects URL-encoded traversal and backslash escapes", () => {
    rejected("%2e%2e/escape.md");
    rejected("docs/%2e%2e%2fescape.md");
    rejected("docs%5cescape.md");
    rejected("a\\b.md");
  });

  it("rejects null bytes and home-relative", () => {
    rejected("README.md\0.png");
    rejected("~/README.md");
  });

  it("rejects non-markdown targets (docs-only invariant)", () => {
    rejected("src/index.ts", "not_markdown");
    rejected("docs/api.html", "not_markdown");
    rejected("package.json", "not_markdown");
    rejected(".env", "not_markdown");
  });

  it("rejects empty and resolves dot-segments", () => {
    rejected("", "empty");
    const r = sanitizeDocPath("./docs/./api.md");
    expect(r.ok && r.value).toBe("docs/api.md");
  });
});
