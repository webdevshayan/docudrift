import "server-only";
import { createHmac, randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";
import { SESSION_SECRET } from "@/lib/config/env";

/**
 * Sessions + token crypto (docs/security.md §2):
 * - SESSION_SECRET-signed session cookies (HMAC-SHA256), httpOnly, secure,
 *   sameSite=lax, 7-day expiry.
 * - PATs encrypted at rest with AES-256-GCM, key scrypt-derived from
 *   SESSION_SECRET; decrypted only in server memory at call time.
 */

export const SESSION_COOKIE = "docudrift_session";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SessionPayload = { accountId: string; email: string; iat: number; exp: number };

function sessionSecretBytes(): Buffer {
  const secret = SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  return Buffer.from(secret, "utf8");
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function signSession(payload: SessionPayload): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const mac = createHmac("sha256", sessionSecretBytes()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifySession(token: string | undefined | null): SessionPayload | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot === -1) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac("sha256", sessionSecretBytes()).update(body).digest();
  let macBytes: Buffer;
  try {
    macBytes = Buffer.from(mac, "base64url");
  } catch {
    return null;
  }
  if (macBytes.length !== expected.length) return null;
  if (!timingSafeEqual(macBytes, expected)) return null;
  let payload: SessionPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
  } catch {
    return null;
  }
  if (!payload.accountId || !payload.email) return null;
  const now = Date.now();
  if (typeof payload.exp !== "number" || payload.exp < now) return null;
  return payload;
}

export function newSessionPayload(accountId: string, email: string, now: number = Date.now()): SessionPayload {
  return { accountId, email, iat: now, exp: now + SESSION_TTL_MS };
}

// ---- token crypto (AES-256-GCM, scrypt from SESSION_SECRET) --------------

let cachedKey: Buffer | null = null;
function tokenKey(): Buffer {
  if (!cachedKey) {
    const secret = SESSION_SECRET;
    if (!secret) throw new Error("SESSION_SECRET is not configured");
    cachedKey = scryptSync(secret, "docudrift-pat-v1", 32);
  }
  return cachedKey;
}

/** Encrypt a PAT at rest. Output: v1.<iv-b64url>.<tag-b64url>.<ct-b64url> */
export function encryptToken(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${b64url(iv)}.${b64url(tag)}.${b64url(ct)}`;
}

export function decryptToken(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  const parts = ciphertext.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1] ?? "", "base64url");
    const tag = Buffer.from(parts[2] ?? "", "base64url");
    const ct = Buffer.from(parts[3] ?? "", "base64url");
    const decipher = createDecipheriv("aes-256-gcm", tokenKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
