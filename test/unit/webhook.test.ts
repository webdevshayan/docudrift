import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { verifyWebhook, verifyHmacSignature } from "@/lib/github/webhook";

const SECRET = "test-webhook-secret-0123456789abcdef";
const body = (payload: unknown) => Buffer.from(JSON.stringify(payload), "utf8");
const sign = (raw: Buffer) => "sha256=" + createHmac("sha256", SECRET).update(raw).digest("hex");

describe("webhook HMAC verification (docs/security.md §1)", () => {
  const pushPayload = {
    repository: { full_name: "acme/widget" },
    head_commit: { timestamp: new Date(Date.now() - 60_000).toISOString() },
  };

  it("accepts a valid signature over the exact raw body bytes", () => {
    const raw = body(pushPayload);
    const res = verifyWebhook({ secret: SECRET, rawBody: raw, signature: sign(raw), event: "push", delivery: "d1", now: Date.now() });
    expect(res.ok).toBe(true);
  });

  it("rejects a tampered body (signature over different bytes)", () => {
    const raw = body(pushPayload);
    const tampered = body({ ...pushPayload, tampered: true });
    const res = verifyWebhook({ secret: SECRET, rawBody: tampered, signature: sign(raw), event: "push", delivery: "d1", now: Date.now() });
    expect(res).toMatchObject({ ok: false, code: "bad_signature" });
  });

  it("rejects a wrong-secret signature", () => {
    const raw = body(pushPayload);
    const evil = "sha256=" + createHmac("sha256", "wrong-secret").update(raw).digest("hex");
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: evil, event: "push", delivery: "d", now: Date.now() }))
      .toMatchObject({ ok: false, code: "bad_signature" });
  });

  it("rejects missing or malformed signature headers", () => {
    const raw = body(pushPayload);
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: null, event: "push", delivery: "d" }))
      .toMatchObject({ ok: false, code: "missing_signature" });
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: "sha1=abc", event: "push", delivery: "d" }))
      .toMatchObject({ ok: false, code: "bad_signature" });
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: "sha256=not-hex", event: "push", delivery: "d" }))
      .toMatchObject({ ok: false, code: "bad_signature" });
  });

  it("WEBHOOK_SECRET unset ⇒ webhook_not_configured (503 upstream, never processed)", () => {
    const raw = body(pushPayload);
    expect(verifyWebhook({ secret: undefined, rawBody: raw, signature: sign(raw), event: "push", delivery: "d" }))
      .toMatchObject({ ok: false, code: "webhook_not_configured" });
  });

  it("event allowlist: only push and installation accepted", () => {
    const raw = body({});
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: sign(raw), event: "fork", delivery: "d" }))
      .toMatchObject({ ok: false, code: "bad_event" });
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: sign(raw), event: null, delivery: "d" }))
      .toMatchObject({ ok: false, code: "bad_event" });
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: sign(raw), event: "installation", delivery: "d" }).ok).toBe(true);
  });

  it("replay window: push events older than 10 minutes are rejected", () => {
    const old = { repository: { full_name: "a/b" }, head_commit: { timestamp: new Date(Date.now() - 11 * 60_000).toISOString() } };
    const raw = body(old);
    expect(verifyWebhook({ secret: SECRET, rawBody: raw, signature: sign(raw), event: "push", delivery: "d", now: Date.now() }))
      .toMatchObject({ ok: false, code: "replayed" });
  });

  it("timing-safe compare: length-mismatched hex rejected before timingSafeEqual", () => {
    const raw = Buffer.from("x");
    expect(verifyHmacSignature(SECRET, raw, "sha256=abcd")).toBe(false);
    expect(verifyHmacSignature(SECRET, raw, null)).toBe(false);
  });
});
