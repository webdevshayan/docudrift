import "server-only";

/**
 * Identity binding (docs/security.md §2, beta auth model). The email is
 * user-supplied and NOT verified in beta, so it must never act alone as an
 * identity: an account is bound to the (email, GitHub login) pair at first
 * sign-in, and the GitHub half is proven by the PAT itself (GET /user).
 *
 * identityMatches() returns false when the presented login conflicts with the
 * existing account's bound login — the caller rejects the sign-in / rotation
 * instead of rebinding the row, which would otherwise hand the victim's
 * repos, scans, and stored PAT to whoever typed their email first.
 */
export function identityMatches(
  existing: { ghLogin: string } | null,
  presentedLogin: string,
): boolean {
  if (!existing) return true; // first sign-in for this email — binds the pair
  return existing.ghLogin === presentedLogin;
}
