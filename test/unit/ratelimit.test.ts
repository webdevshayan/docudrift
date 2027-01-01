import { describe, it, expect, beforeAll } from "vitest";
import { consumeRate, peekRate, windowFor } from "@/lib/security/ratelimit";

/**
 * Table-backed rate limits (docs/security.md §6): 10 scans/day/repo free
 * (11th blocked with reset time), window rollover, paid-plan limits.
 */
beforeAll(async () => {
  process.env.SESSION_SECRET = "ratelimit-test-session-secret-32b";
});

describe("rate limiter (docs/security.md §6)", () => {
  it("11th scan in a 24h window is blocked with a reset time", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-scan");
    const now = 1_700_000_000_000;
    let last: Awaited<ReturnType<typeof consumeRate>> | null = null;
    for (let i = 0; i < 11; i++) {
      last = await consumeRate(client, "scan:R1", now, { plan: "free" });
    }
    expect(last?.allowed).toBe(false);
    expect(last?.count).toBe(11);
    expect(last?.limit).toBe(10);
    expect(last?.resetAt).toBe(now + windowFor('scan').lengthMs);
    expect(last?.resetAt).toBeGreaterThan(now);
  });

  it("window rollover resets the counter", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-rollover");
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 10; i++) await consumeRate(client, "scan:R2", t0, { plan: "free" });
    const blocked = await consumeRate(client, "scan:R2", t0 + 1000, { plan: "free" });
    expect(blocked.allowed).toBe(false);
    const after = await consumeRate(client, "scan:R2", t0 + windowFor('scan').lengthMs + 1, { plan: "free" });
    expect(after.allowed).toBe(true);
    expect(after.count).toBe(1);
  });

  it("paid plan gets 100 scans/day", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-paid");
    const now = 1_700_000_000_000;
    let last: Awaited<ReturnType<typeof consumeRate>> | null = null;
    for (let i = 0; i < 11; i++) last = await consumeRate(client, "scan:P1", now, { plan: "paid" });
    expect(last?.allowed).toBe(true);
    expect(last?.limit).toBe(100);
  });

  it("PR quota: 6th PR attempt in a 30-day window blocked (docs/pr-engine.md §6)", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-pr");
    const now = 1_700_000_000_000;
    let last: Awaited<ReturnType<typeof consumeRate>> | null = null;
    for (let i = 0; i < 6; i++) last = await consumeRate(client, "pr:R3", now, { plan: "free" });
    expect(last?.allowed).toBe(false);
    expect(last?.count).toBe(6);
    expect(last?.resetAt).toBe(now + windowFor('pr').lengthMs);
  });

  it("webhook burst brake: 60/min per source ip", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-wh");
    const now = 1_700_000_000_000;
    const r = await consumeRate(client, "wh:1.2.3.4", now);
    expect(r.limit).toBe(60);
    await peekRate(client, "wh:1.2.3.4", now);
  });

  it("peek does not consume and reports active-window state", async () => {
    const { initTestDb } = await import("../helpers/db");
    const client = await initTestDb("rate-peek");
    const now = 1_700_000_000_000;
    await consumeRate(client, "scan:R4", now);
    const a = await peekRate(client, "scan:R4", now + 5000, "free");
    expect(a.count).toBe(1);
    expect(a.allowed).toBe(true);
    const p1 = await peekRate(client, "scan:R4", now + 5000, "free");
    expect(p1.count).toBe(1); // unchanged
    const stale = await peekRate(client, "scan:R4", now + windowFor('scan').lengthMs + 5000, "free");
    expect(stale.count).toBe(0); // window expired
  });
});
