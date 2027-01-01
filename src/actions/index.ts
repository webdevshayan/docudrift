"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ensureDb, getClient } from "@/lib/db/client";
import { getAccount, getAccountByEmail, upsertAccountByEmail, insertRepo, insertConfigForRepo, getRepoForOwner, getRunningScanForRepo, insertScan, dismissDriftForOwner, setThresholdForOwner } from "@/lib/db/repo";
import { createGithubClient, GithubApiError } from "@/lib/github/client";
import { encryptToken, decryptToken, signSession, newSessionPayload, SESSION_COOKIE } from "@/lib/security/session";
import { identityMatches } from "@/lib/security/identity";
import { consumeRate } from "@/lib/security/ratelimit";
import { drainScanNow, DRAIN_BUDGET_MS } from "@/lib/scan/drain";
import { getSession } from "@/lib/security/auth";

/**
 * Server actions (docs/api.md §2): zod-validated input, session-authenticated,
 * owner-scoped, revalidatePath on success. Return shape:
 * { ok: true, ...data } | { ok: false, error: ErrorCode, message }.
 */

export type ActionResult = { ok: true; [k: string]: unknown } | { ok: false; error: string; message: string };

const SignInInput = z.object({
  email: z.string().email(),
  ghPat: z.string().min(20).max(255),
});

export async function signin(input: z.input<typeof SignInInput>): Promise<ActionResult> {
  const parsed = SignInInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", message: "Email and a GitHub PAT are required." };
  }
  await ensureDb();

  // Validate the PAT with GitHub (docs/api.md: resolve identity) — the token
  // itself is never logged or echoed back.
  let ghLogin: string;
  try {
    const gh = createGithubClient({ token: parsed.data.ghPat });
    ghLogin = (await gh.getUser()).login;
  } catch (e) {
    if (e instanceof GithubApiError) {
      return { ok: false, error: "token_insufficient", message: "GitHub rejected this token. Use a fine-grained PAT with Contents and Pull requests read/write." };
    }
    return { ok: false, error: "internal", message: "Could not reach GitHub." };
  }

  // Email is user-supplied and NOT verified in beta — it must never act alone
  // as an identity. Identity = (email, GitHub login) pair: an existing email
  // can only be signed into with a PAT of the SAME GitHub login, so an
  // attacker presenting their own PAT under a victim's email cannot inherit
  // the victim's account (repos, stored PAT, scans). GitHub identity is
  // proven by the token itself (GET /user); email binding is first-come.
  const existing = await getAccountByEmail(parsed.data.email);
  if (!identityMatches(existing, ghLogin)) {
    return {
      ok: false,
      error: "email_taken",
      message: "This email is already linked to a different GitHub account. Sign in with that account's PAT or use another email.",
    };
  }

  const account = await upsertAccountByEmail({
    email: parsed.data.email,
    ghLogin,
    ghTokenEncrypted: encryptToken(parsed.data.ghPat),
    now: Date.now(),
  });

  const payload = newSessionPayload(account.id, account.email);
  const store = await cookies();
  store.set(SESSION_COOKIE, signSession(payload), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60,
    path: "/",
  });
  redirect("/dashboard");
}

const AddRepoInput = z.object({
  ghOwner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  ghName: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
});

export async function addRepo(input: z.input<typeof AddRepoInput>): Promise<ActionResult> {
  const accountId = await requireAccount();
  if (accountId === null) return { ok: false, error: "unauthorized", message: "Sign in first." };
  const parsed = AddRepoInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", message: "Owner and repository name are required." };
  }
  await ensureDb();
  const account = await getAccount(accountId);
  const tokenEncrypted = account?.ghTokenEncrypted ?? null;
  if (!tokenEncrypted) {
    return { ok: false, error: "unauthorized", message: "No GitHub token on file. Re-enter your PAT in settings." };
  }

  const gh = createGithubClient({ token: decryptToken(tokenEncrypted) ?? "" });
  let defaultBranch = "main";
  try {
    const info = await gh.getRepo(parsed.data.ghOwner, parsed.data.ghName);
    defaultBranch = info.default_branch ?? "main";
  } catch (e) {
    if (e instanceof GithubApiError && (e.code === "repo_not_found" || e.code === "token_insufficient")) {
      return { ok: false, error: e.code, message: e.code === "repo_not_found" ? "Repository not found on GitHub." : "Your token lacks access to this repository." };
    }
    return { ok: false, error: "internal", message: "Could not reach GitHub." };
  }

  const now = Date.now();
  let initialScanId: string | null = null;
  let newRepoId: string | null = null;
  try {
    const repo = await insertRepo({
      ownerAccountId: accountId,
      ghOwner: parsed.data.ghOwner,
      ghName: parsed.data.ghName,
      defaultBranch,
      now,
    });
    newRepoId = repo.id;
    await insertConfigForRepo(repo.id);
    const scan = await insertScan({ repoId: repo.id, now, status: "queued" });
    initialScanId = scan.id;
  } catch (e) {
    // UNIQUE(owner_account_id, gh_owner, gh_name) — friendly duplicate error.
    // Drizzle wraps driver errors, so check the cause chain too.
    const msg = [e instanceof Error ? e.message : "", e instanceof Error && e.cause instanceof Error ? e.cause.message : ""].join(" ");
    if (/UNIQUE/i.test(msg)) {
      return { ok: false, error: "duplicate", message: "You are already watching this repository." };
    }
    throw e;
  }

  // Drain the initial scan synchronously (55s budget, page maxDuration=60):
  // serverless has no background worker, so an enqueue alone would sit until
  // the heartbeat. Deadline-aware — partial results persist on budget hit.
  if (initialScanId) {
    try {
      await drainScanNow(initialScanId, DRAIN_BUDGET_MS);
    } catch {
      // stay queued — the scan heartbeat drains it within 2 minutes
    }
  }
  revalidatePath("/dashboard");
  if (newRepoId) revalidatePath(`/dashboard/repos/${newRepoId}`);
  return { ok: true };
}

const RepoIdInput = z.object({ repoId: z.string().min(10).max(64) });

export async function startScan(input: z.input<typeof RepoIdInput>): Promise<ActionResult> {
  const accountId = await requireAccount();
  if (accountId === null) return { ok: false, error: "unauthorized", message: "Sign in first." };
  const parsed = RepoIdInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input", message: "repoId is required." };
  await ensureDb();

  // Ownership check (docs/security.md §7) — foreign ids behave as not_found.
  const repo = await getRepoForOwner(accountId, parsed.data.repoId);
  if (!repo) return { ok: false, error: "not_found", message: "Repository not found." };

  // In-flight guard: one running scan per repo (docs/security.md §6).
  const running = await getRunningScanForRepo(repo.id);
  if (running) return { ok: false, error: "scan_in_flight", message: "A scan is already running for this repo." };

  // Rate limit: 10/day/repo free, 100/day paid (docs/security.md §6).
  const rate = await consumeRate(getClient(), `scan:${repo.id}`, Date.now(), { plan: repo.plan });
  if (!rate.allowed) {
    return {
      ok: false,
      error: "rate_limited",
      message: `Scan limit reached (${rate.limit}/day on ${repo.plan} plan). Resets at ${new Date(rate.resetAt).toISOString()}.`,
    };
  }

  const scan = await insertScan({ repoId: repo.id, now: Date.now(), status: "queued" });

  // Responsive "Scan now": drain synchronously in this request with a 55s
  // budget so small repos complete immediately and the UI shows results when
  // the action returns. Deadline-aware: on budget hit the scan persists
  // partial state; the scan-heartbeat workflow remains the safety net.
  let outcome: Awaited<ReturnType<typeof drainScanNow>> | null = null;
  try {
    outcome = await drainScanNow(scan.id, DRAIN_BUDGET_MS);
  } catch {
    // leave queued — heartbeat drains within 2 minutes
    outcome = null;
  }

  revalidatePath("/dashboard");
  revalidatePath(`/dashboard/repos/${repo.id}`);
  return {
    ok: true,
    scanId: scan.id,
    ...(outcome ? { status: outcome.status, driftsCount: outcome.driftsCount, prsOpened: outcome.prsOpened } : { status: "queued" }),
  };
}

const DriftIdInput = z.object({ driftId: z.string().min(10).max(64) });

export async function dismissDrift(input: z.input<typeof DriftIdInput>): Promise<ActionResult> {
  const accountId = await requireAccount();
  if (accountId === null) return { ok: false, error: "unauthorized", message: "Sign in first." };
  const parsed = DriftIdInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input", message: "driftId is required." };
  await ensureDb();
  const ok = await dismissDriftForOwner(accountId, parsed.data.driftId);
  if (!ok) return { ok: false, error: "not_found", message: "Drift not found." };
  revalidatePath("/dashboard");
  return { ok: true };
}

const ThresholdInput = z.object({
  repoId: z.string().min(10).max(64),
  threshold: z.number().min(0.3).max(0.95),
});

export async function setThreshold(input: z.input<typeof ThresholdInput>): Promise<ActionResult> {
  const accountId = await requireAccount();
  if (accountId === null) return { ok: false, error: "unauthorized", message: "Sign in first." };
  const parsed = ThresholdInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_threshold", message: "Threshold must be between 0.3 and 0.95." };
  await ensureDb();
  const ok = await setThresholdForOwner(accountId, parsed.data.repoId, parsed.data.threshold);
  if (!ok) return { ok: false, error: "not_found", message: "Repository not found." };
  revalidatePath(`/dashboard/repos/${parsed.data.repoId}`);
  return { ok: true };
}

const PatInput = z.object({ ghPat: z.string().min(20).max(255) });

/** Rotate the stored PAT (docs/api.md /dashboard/settings token rotation). */
export async function rotatePat(input: z.input<typeof PatInput>): Promise<ActionResult> {
  const accountId = await requireAccount();
  if (accountId === null) return { ok: false, error: "unauthorized", message: "Sign in first." };
  const parsed = PatInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input", message: "A GitHub PAT is required." };
  await ensureDb();
  const session = await getSession();
  if (!session) return { ok: false, error: "unauthorized", message: "Sign in first." };

  let ghLogin: string;
  try {
    const gh = createGithubClient({ token: parsed.data.ghPat });
    ghLogin = (await gh.getUser()).login;
  } catch {
    return { ok: false, error: "token_insufficient", message: "GitHub rejected this token." };
  }

  // Identity binding (docs/security.md §2): the rotated PAT must belong to the
  // same GitHub login the account was created with — rotation changes the
  // credential, never the identity. Swapping in another account's token here
  // would silently move this account's repos onto someone else's credentials.
  const account = await getAccountByEmail(session.email);
  if (!identityMatches(account, ghLogin)) {
    return {
      ok: false,
      error: "token_identity_mismatch",
      message: "That PAT belongs to a different GitHub account. Rotate with a token issued to the same login.",
    };
  }

  await upsertAccountByEmail({
    email: session.email,
    ghLogin,
    ghTokenEncrypted: encryptToken(parsed.data.ghPat),
    now: Date.now(),
  });
  revalidatePath("/dashboard/settings");
  return { ok: true };
}

// ---- internal helpers (server-only, never exported to the client bundle) --

async function requireAccount(): Promise<string | null> {
  const session = await getSession();
  return session?.accountId ?? null;
}
