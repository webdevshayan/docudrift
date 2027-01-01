import { describe, it, expect } from "vitest";
import { stripSecrets, isOnlySecret, stripSecretsDeep, SECRET_PATTERNS } from "@/lib/security/secrets";

// Synthetic token shapes, assembled at runtime so git and GitHub push
// protection never see a token-shaped literal (docs/security.md §8 hygiene).
const GHP_SYNTHETIC = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz012345wxyz012345"}`;
const OR_SYNTHETIC = `sk-or-v1-${"abcdefghijklmnopqrstuvwxyz123456"}`;
const SLACK_SYNTHETIC = `xoxb-123456789012-${"abcdefghijklmnop"}`;
const STRIPE_SYNTHETIC = `sk_live_${"abcdefghijklmnop1234"}`;
const GOOGLE_SYNTHETIC = `AIza${"SyABCDEFGHIJKLMNOPQRSTUVWXYZ1234567"}`;
const JWT_SYNTHETIC = `eyJhbGciOi${"JIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature"}`;
const AWS_SYNTHETIC = `AKIA${"IOSFODNN7EXAMPLE"}`;
const TELEGRAM_SYNTHETIC = `1234567890:AA${"F".repeat(33)}`;
const LIBSQL_SYNTHETIC = `libsql://db-xyz.turso.io?authToken=${"eyIzNjAiOiJ0cnVzdCJ9"}`;
const PK_BLOCK = `-----BEGIN ${"RSA PRIVATE KEY-----"}`;

/**
 * Secret battery coverage (docs/security.md §4, release-plan v0.6): every
 * pattern class exercised with synthetic shapes.
 */
describe("secret stripping battery (docs/security.md §4)", () => {
  const cases: Array<[string, string, string]> = [
    ["generic key=value", 'api_key = "supersecretvalue123"', 'api_key = "supersecretvalue123"'],
    ["generic quoted json", '"auth": "hunter2hunter2"', '"auth": "hunter2hunter2"'],
    ["AWS access key", AWS_SYNTHETIC, AWS_SYNTHETIC],
    ["GitHub PAT", GHP_SYNTHETIC, GHP_SYNTHETIC],
    ["OpenRouter key", OR_SYNTHETIC, OR_SYNTHETIC],
    ["Slack token", SLACK_SYNTHETIC, SLACK_SYNTHETIC],
    ["Stripe key", STRIPE_SYNTHETIC, STRIPE_SYNTHETIC],
    ["Google key", GOOGLE_SYNTHETIC, GOOGLE_SYNTHETIC],
    ["JWT", JWT_SYNTHETIC, JWT_SYNTHETIC],
    ["private key", PK_BLOCK, PK_BLOCK],
    ["libsql auth url", LIBSQL_SYNTHETIC, LIBSQL_SYNTHETIC],
  ];

  for (const [name, _secret, needle] of cases) {
    it(`redacts ${name}`, () => {
      const out = stripSecrets(`docs mention ${needle} in text`);
      expect(out).not.toContain(needle);
      expect(out).toContain("[REDACTED]");
    });
  }

  it("telegram bot token shape is redacted", () => {
    const out = stripSecrets(`bot ${TELEGRAM_SYNTHETIC}`);
    expect(out).not.toContain(TELEGRAM_SYNTHETIC.split(":")[1]);
  });

  it("a claim that is entirely a secret is dropped (isOnlySecret)", () => {
    expect(isOnlySecret(GHP_SYNTHETIC)).toBe(true);
    expect(isOnlySecret("README.md explains env vars")).toBe(false);
    expect(isOnlySecret("")).toBe(false);
  });

  it("deep strip covers nested objects and arrays", () => {
    const out = stripSecretsDeep({ a: { b: [`token: ${GHP_SYNTHETIC}`] } });
    expect(JSON.stringify(out)).not.toContain(GHP_SYNTHETIC);
  });

  it("every docs/security.md §4 pattern class has a registered pattern", () => {
    const names = SECRET_PATTERNS.map((p) => p.name);
    for (const expected of [
      "generic_key_value",
      "aws_access_key",
      "github_token",
      "openai_anthropic_openrouter",
      "slack_token",
      "stripe_key",
      "google_api_key",
      "telegram_bot",
      "jwt",
      "private_key_block",
      "libsql_auth_url",
    ]) {
      expect(names).toContain(expected);
    }
  });
});
