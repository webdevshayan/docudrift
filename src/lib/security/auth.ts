import "server-only";
import { cookies } from "next/headers";
import { verifySession, SESSION_COOKIE, type SessionPayload } from "@/lib/security/session";

/**
 * RSC-side session accessor (docs/security.md §2). Returns null when no valid
 * session cookie — callers redirect to /signin. The accountId from this
 * payload is the ONLY owner scope source for every DB query (docs/security.md §7).
 */
export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  return verifySession(store.get(SESSION_COOKIE)?.value);
}

export async function requireSessionAccountId(): Promise<string | null> {
  const session = await getSession();
  return session?.accountId ?? null;
}
