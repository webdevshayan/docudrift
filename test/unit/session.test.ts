import { describe, it, expect, beforeAll } from "vitest";

/**
 * Session + token crypto (docs/security.md §2). SESSION_SECRET is injected
 * before any module import in this file (vitest forks isolate module graphs).
 */
const SYNTH_PAT = `github_pat_${"11ABCDEF01234567890123456789012345"}`;

beforeAll(() => {
  process.env.SESSION_SECRET = "unit-test-session-secret-unit-test-32b";
});

const importModules = async () => {
  const { signSession, verifySession, newSessionPayload, encryptToken, decryptToken, SESSION_COOKIE } = await import(
    "@/lib/security/session"
  );
  return { signSession, verifySession, newSessionPayload, encryptToken, decryptToken, SESSION_COOKIE };
};

describe("session cookies (docs/security.md §2)", () => {
  it("roundtrips a signed payload", async () => {
    const { signSession, verifySession, newSessionPayload } = await importModules();
    const payload = newSessionPayload("ACC123", "a@b.c");
    const token = signSession(payload);
    const verified = verifySession(token);
    expect(verified?.accountId).toBe("ACC123");
    expect(verified?.email).toBe("a@b.c");
  });

  it("rejects tampered bodies and signatures", async () => {
    const { signSession, verifySession, newSessionPayload } = await importModules();
    const token = signSession(newSessionPayload("ACC123", "a@b.c"));
    const [body, mac] = token.split(".");
    const evilBody = Buffer.from(JSON.stringify({ accountId: "VICTIM", email: "x@y.z", exp: Date.now() + 999999 })).toString("base64url");
    expect(verifySession(`${evilBody}.${mac}`)).toBeNull();
    expect(verifySession(`${body}.deadbeef`)).toBeNull();
    expect(verifySession("garbage")).toBeNull();
    expect(verifySession(undefined)).toBeNull();
  });

  it("rejects expired sessions (7-day expiry)", async () => {
    const { signSession, verifySession } = await importModules();
    const expired = signSession({ accountId: "A", email: "e", iat: 0, exp: Date.now() - 1000 });
    expect(verifySession(expired)).toBeNull();
  });

  it("cookie name matches SESSION_COOKIE constant", async () => {
    const { SESSION_COOKIE } = await importModules();
    expect(SESSION_COOKIE).toBe("docudrift_session");
  });
});

describe("PAT encryption at rest (docs/security.md §2)", () => {
  it("AES-256-GCM roundtrip", async () => {
    const { encryptToken, decryptToken } = await importModules();
    const enc = encryptToken(SYNTH_PAT);
    expect(enc.startsWith("v1.")).toBe(true);
    expect(decryptToken(enc)).toBe(SYNTH_PAT);
  });

  it("ciphertext never contains the plaintext; tampering fails closed", async () => {
    const { encryptToken, decryptToken } = await importModules();
    const plaintext = `ghp_${"supersecrettokenvalue123456"}`;
    const enc = encryptToken(plaintext);
    expect(enc).not.toContain(plaintext);
    const parts = enc.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.AAAA`;
    expect(decryptToken(tampered)).toBeNull();
    expect(decryptToken("junk")).toBeNull();
    expect(decryptToken(null)).toBeNull();
  });

  it("unique IVs: two encryptions differ", async () => {
    const { encryptToken } = await importModules();
    expect(encryptToken("same")).not.toBe(encryptToken("same"));
  });
});
