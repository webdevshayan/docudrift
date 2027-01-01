import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signature verification (docs/security.md §1): HMAC-SHA256 over the
 * raw body bytes, timing-safe compare, event allowlist, 10-minute replay
 * window. Gated by WEBHOOK_SECRET presence — 503 when unset, and no unsigned
 * traffic is ever processed.
 */

export const ALLOWED_EVENTS = new Set(["push", "installation"]);
export const REPLAY_WINDOW_MS = 10 * 60 * 1000;

export type WebhookVerifyResult =
  | { ok: true; event: string; delivery: string | null }
  | { ok: false; code: "webhook_not_configured" | "missing_signature" | "bad_signature" | "bad_event" | "replayed"; message: string };

/** Constant-time HMAC compare with length pre-check (timingSafeEqual throws). */
export function verifyHmacSignature(secret: string, rawBody: Buffer, signatureHeader: string | null): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const hex = signatureHeader.slice(7);
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const mac = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(mac, "hex");
  const b = Buffer.from(hex.toLowerCase(), "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyWebhook(
  opts: {
    secret: string | undefined;
    rawBody: Buffer;
    signature: string | null;
    event: string | null;
    delivery: string | null;
    now?: number;
  },
): WebhookVerifyResult {
  const { secret, rawBody, signature, event } = opts;
  if (!secret) {
    // App not registered yet (docs/architecture.md §6.2) — 503, never process.
    return { ok: false, code: "webhook_not_configured", message: "webhook not configured" };
  }
  if (!verifyHmacSignature(secret, rawBody, signature)) {
    return {
      ok: false,
      code: signature ? "bad_signature" : "missing_signature",
      message: "invalid signature",
    };
  }
  if (!event || !ALLOWED_EVENTS.has(event)) {
    return { ok: false, code: "bad_event", message: "event not allowed" };
  }
  // Replay window: X-GitHub-Delivery is a GUID (not a timestamp), so the
  // window is enforced via the event payload timestamp when present
  // (push: repository.pushed_at / head_commit.timestamp; installation: no
  // timestamp — accepted, GitHub retries are idempotent upserts).
  if (event === "push" && opts.now !== undefined) {
    let payload: { pushed_at?: string; head_commit?: { timestamp?: string } } = {};
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as typeof payload;
    } catch {
      return { ok: false, code: "bad_signature", message: "invalid payload" };
    }
    const ts = payload.head_commit?.timestamp ?? payload.pushed_at;
    if (ts) {
      const t = Date.parse(ts);
      if (Number.isFinite(t) && opts.now - t > REPLAY_WINDOW_MS) {
        return { ok: false, code: "replayed", message: "event too old" };
      }
    }
  }
  return { ok: true, event, delivery: opts.delivery };
}
