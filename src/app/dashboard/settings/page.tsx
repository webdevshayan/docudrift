import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getSession } from "@/lib/security/auth";
import { ensureDb, getClient } from "@/lib/db/client";
import { getAccount } from "@/lib/db/repo";
import { listReposForOwner } from "@/lib/db/repo";
import { peekRate } from "@/lib/security/ratelimit";
import PatRotationForm from "@/components/PatRotationForm";

export const dynamic = "force-dynamic";


// Auth-gated surface — never indexed (docs/perf-seo-review.md §SEO).
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** /dashboard/settings (docs/api.md §1): account info, token rotation, quotas. */
export default async function SettingsPage() {
  const session = await getSession();
  if (!session) redirect("/signin");
  await ensureDb();

  const account = await getAccount(session.accountId);
  const repos = await listReposForOwner(session.accountId);
  const now = Date.now();

  // Quota usage across watched repos (docs/api.md settings).
  let scansToday = 0;
  let prsThisMonth = 0;
  let scanLimit = 0;
  let prLimit = 0;
  for (const repo of repos) {
    const s = await peekRate(getClient(), `scan:${repo.id}`, now, repo.plan);
    const p = await peekRate(getClient(), `pr:${repo.id}`, now, repo.plan);
    scansToday += s.count;
    prsThisMonth += p.count;
    scanLimit = Math.max(scanLimit, s.limit);
    if (Number.isFinite(p.limit)) prLimit = Math.max(prLimit, p.limit);
  }

  let dbOk = true;
  try {
    await getClient().execute("SELECT 1");
  } catch {
    dbOk = false;
  }

  return (
    <main className="mx-auto min-h-screen max-w-3xl px-6 py-12">
      <header className="mb-8">
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="mt-1 text-sm text-zinc-500">Account, token, and plan usage.</p>
      </header>

      <section className="mb-8 rounded-xl border border-zinc-800 p-5 text-sm">
        <h2 className="mb-3 font-medium text-zinc-300">Account</h2>
        <p className="text-zinc-400">
          Email: <span className="text-zinc-200">{account?.email ?? session.email}</span>
        </p>
        <p className="text-zinc-400">
          GitHub login: <span className="text-zinc-200">{account?.ghLogin ?? "—"}</span>
        </p>
        <p className="text-zinc-400">
          Plan: <span className="text-zinc-200">free</span> · DB:{" "}
          <span className={dbOk ? "text-emerald-300" : "text-red-300"}>{dbOk ? "connected" : "unreachable"}</span>
        </p>
      </section>

      <section className="mb-8 rounded-xl border border-zinc-800 p-5">
        <h2 className="mb-3 font-medium text-zinc-300">GitHub token</h2>
        <PatRotationForm />
      </section>

      <section className="rounded-xl border border-zinc-800 p-5 text-sm">
        <h2 className="mb-3 font-medium text-zinc-300">Quota usage</h2>
        <p className="text-zinc-400">
          Scans today: <span className="text-zinc-200">{scansToday}</span> / {scanLimit || 10} per repo (free)
        </p>
        <p className="text-zinc-400">
          PRs this month: <span className="text-zinc-200">{prsThisMonth}</span> / {prLimit || 5} per repo (free)
        </p>
      </section>
    </main>
  );
}
