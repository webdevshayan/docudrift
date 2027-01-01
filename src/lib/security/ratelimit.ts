import type { Client } from "@libsql/client";

/**
 * Table-backed rate limiter (docs/security.md §6). rate_limits(key,
 * window_start, count) with atomic upsert and window rollover. Window length
 * derived from key prefix: scan→24h, pr→30d, wh→60s (docs/data-model.md).
 */

export type RateWindow = { lengthMs: number; limit: number };

export const RATE_WINDOWS: Record<string, RateWindow> = {
  scan: { lengthMs: 24 * 60 * 60 * 1000, limit: 10 },
  pr: { lengthMs: 30 * 24 * 60 * 60 * 1000, limit: 5 },
  wh: { lengthMs: 60 * 1000, limit: 60 },
};

const PAID_LIMITS: Partial<Record<string, number>> = {
  scan: 100,
  pr: Number.POSITIVE_INFINITY,
};

export function windowFor(key: string): RateWindow {
  const prefix = key.split(":")[0] ?? "";
  const w = RATE_WINDOWS[prefix];
  if (!w) throw new Error(`no rate window for key prefix "${prefix}"`);
  return w;
}

export type RateResult = {
  allowed: boolean;
  count: number;
  limit: number;
  /** epoch ms when the current window rolls over (for reset-time messaging) */
  resetAt: number;
};

/**
 * Consume one unit of the counter. Atomic upsert: INSERT ... ON CONFLICT
 * with window rollover when now - window_start > window_length.
 */
export async function consumeRate(
  client: Client,
  key: string,
  now: number,
  opts?: { plan?: string; amount?: number },
): Promise<RateResult> {
  const w = windowFor(key);
  const prefix = key.split(":")[0] ?? "";
  let limit = w.limit;
  const paid = PAID_LIMITS[prefix];
  if (opts?.plan === "paid" && paid !== undefined) {
    limit = paid === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : paid;
  }
  const amount = opts?.amount ?? 1;

  const res = await client.execute({
    sql: `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            window_start = CASE WHEN excluded.window_start - rate_limits.window_start >= ? THEN excluded.window_start ELSE rate_limits.window_start END,
            count = CASE WHEN excluded.window_start - rate_limits.window_start >= ? THEN excluded.count ELSE rate_limits.count + excluded.count END
          RETURNING window_start, count`,
    args: [key, now, amount, w.lengthMs, w.lengthMs],
  });

  const row = res.rows[0];
  const windowStart = Number(row?.window_start ?? now);
  const count = Number(row?.count ?? amount);
  return {
    allowed: count <= limit,
    count,
    limit,
    resetAt: windowStart + w.lengthMs,
  };
}

/** Read-only peek (dashboard quota display, docs/api.md /dashboard/settings). */
export async function peekRate(client: Client, key: string, now: number, plan?: string): Promise<RateResult> {
  const w = windowFor(key);
  const prefix = key.split(":")[0] ?? "";
  let limit = w.limit;
  const paid = PAID_LIMITS[prefix];
  if (plan === "paid" && paid !== undefined) {
    limit = paid === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : paid;
  }
  const res = await client.execute({ sql: "SELECT window_start, count FROM rate_limits WHERE key = ?", args: [key] });
  const row = res.rows[0];
  const windowStart = Number(row?.window_start ?? now);
  const active = now - windowStart < w.lengthMs;
  const count = active ? Number(row?.count ?? 0) : 0;
  return {
    allowed: count < limit,
    count,
    limit,
    resetAt: active ? windowStart + w.lengthMs : now + w.lengthMs,
  };
}
