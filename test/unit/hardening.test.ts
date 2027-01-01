import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { sanitizeFixForDocs, sanitizeMarkdown } from "@/lib/pr/sanitize";
import { buildPrBody } from "@/lib/pr/engine";
import { identityMatches } from "@/lib/security/identity";
import type { Drift } from "@/lib/db/schema";

/**
 * Hardening round: proposed fixes get committed INTO user doc files
 * (docs/security.md §5.2 "PR bodies and proposed fixes") — they must carry no
 * executable HTML, no script-scheme links, no secrets; and file content is
 * not a notification surface so @mentions must NOT be mangled.
 */
describe("sanitizeFixForDocs (proposed fix → committed doc content)", () => {
  it("strips script tags with bodies", () => {
    expect(sanitizeFixForDocs("Use the CLI.\n<script>alert('x')</script>\nDone.")).toBe(
      "Use the CLI.\n\nDone.",
    );
  });

  it("strips img/iframe/svg tags and inline event handlers", () => {
    const out = sanitizeFixForDocs('<img src=x onerror="fetch(1)"> and <iframe src="javascript:1"></iframe>');
    expect(out).not.toMatch(/<img/i);
    expect(out).not.toMatch(/<iframe/i);
    expect(out).not.toMatch(/onerror/i);
  });

  it("blocks javascript:/data: schemes", () => {
    expect(sanitizeFixForDocs("click [x](javascript:alert(1))")).not.toContain("javascript:");
    expect(sanitizeFixForDocs("see data:text/html;base64,AAAA")).not.toContain("data:text/html");
  });

  it("strips embedded secrets (model echo defense)", () => {
    const out = sanitizeFixForDocs("Configure OPENROUTER with sk-abcdefghij1234567890abcdefghij before use.");
    expect(out).not.toContain("sk-abcdefghij1234567890abcdefghij");
    expect(out).toContain("[REDACTED]");
  });

  it("does NOT mangle @mentions — file content is not a notification surface", () => {
    expect(sanitizeFixForDocs("ping @webdevshayan or email team@example.com")).toBe(
      "ping @webdevshayan or email team@example.com",
    );
  });

  it("keeps ordinary markdown intact", () => {
    const md = "## Setup\n\nSet `LOG_LEVEL=debug` — see docs/api.md:12 for details.\n";
    expect(sanitizeFixForDocs(md)).toBe(md);
  });

  it("caps length at 4000 chars", () => {
    expect(sanitizeFixForDocs("x".repeat(5000)).length).toBe(4000);
  });
});

/**
 * Identity binding (docs/security.md §2): email is unverified in beta, so an
 * account is bound to the (email, GitHub login) pair — a PAT proves the
 * GitHub half via GET /user. Rejecting a conflicting login prevents
 * account takeover by presenting a different PAT under a victim's email.
 */
describe("identityMatches (email↔GitHub-login binding)", () => {
  const victim = { ghLogin: "victim-gh" };

  it("first sign-in for an unknown email binds the pair", () => {
    expect(identityMatches(null, "attacker")).toBe(true);
  });

  it("same login as the bound account passes (rotation, re-login)", () => {
    expect(identityMatches(victim, "victim-gh")).toBe(true);
  });

  it("different login under a bound email is rejected", () => {
    expect(identityMatches(victim, "attacker")).toBe(false);
  });

  it("case-exact comparison — GitHub logins are case-insensitive but we compare exactly", () => {
    expect(identityMatches(victim, "Victim-Gh")).toBe(false);
  });
});

/**
 * PAT/secret leak surfaces (docs/security.md §2/§4/§8): the PAT must never
 * appear in PR bodies, evidence lines, or sanitized output — even when a claim
 * or code path echoes a token — and the server code must contain no console
 * logging that could carry tokens.
 */
const PAT = "github_pat_11AAAAAAA0aaaaaaaaaaaaaaa1";
const CLASSIC = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

describe("PAT never leaks into outbound surfaces", () => {
  function driftWithSecret(claim: string, reality: string, fix: string): Drift {
    return {
      id: "01TESTDRIFT0000000000000",
      scanId: "01TESTSCAN000000000000000",
      docPath: "README.md",
      docLine: 3,
      codePath: "src/auth.ts",
      codeLine: 7,
      category: "behavior",
      claim,
      codeReality: reality,
      confidence: 0.9,
      proposedFix: fix,
      prUrl: null,
      prNumber: null,
      status: "open",
      createdAt: Date.now(),
    };
  }

  it("buildPrBody redacts tokens from claims, reality, and fixes", () => {
    const rows = [
      { drift: driftWithSecret(`login with ${CLASSIC}`, `token ${PAT} is read at runtime`, `set TOKEN=${CLASSIC} then use ${PAT}`), path: "README.md" },
    ];
    const body = buildPrBody(1, rows, "main");
    expect(body).not.toContain(CLASSIC);
    expect(body).not.toContain(PAT);
    expect(body).toContain("[REDACTED]");
  });

  it("sanitizeMarkdown redacts every secret battery shape", () => {
    for (const shape of [PAT, CLASSIC, "AKIA" + "ABCDEFGHIJKLMNOP", "xoxb-123456789012", "sk-live-abcdefghijklmnop"]) {
      expect(sanitizeMarkdown(`here ${shape}`)).not.toContain(shape);
    }
  });

  it("no console logging in server code (tokens must never hit logs)", () => {
    const paths = collectSrcFiles();
    for (const file of paths) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} must not log to console`).not.toMatch(/console\.(log|info|debug|warn|error)\s*\(/);
    }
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
