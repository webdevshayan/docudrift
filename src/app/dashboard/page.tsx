import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/security/auth";
import { ensureDb } from "@/lib/db/client";
import { listReposForOwner } from "@/lib/db/repo";
import { AddRepoForm, StartScanButton } from "@/components/AddRepoForm";
import LiveRefresh from "@/components/LiveRefresh";

// "Scan now" drains synchronously (55s budget) inside server actions on this
// segment — allow up to the Vercel function cap.
export const maxDuration = 60;

export const dynamic = "force-dynamic";


// Auth-gated surface — never indexed (docs/perf-seo-review.md §SEO).
export const metadata: Metadata = { robots: { index: false, follow: false } };

function statusBadge(status: string | null): { label: string; cls: string } {
  switch (status) {
    case "finished":
      return { label: "finished", cls: "text-emerald-300 border-emerald-800" };
    case "running":
      return { label: "running", cls: "text-amber-300 border-amber-800" };
    case "queued":
      return { label: "queued", cls: "text-sky-300 border-sky-800" };
    case "failed":
      return { label: "failed", cls: "text-red-300 border-red-800" };
    default:
      return { label: "no scans yet", cls: "text-zinc-400 border-zinc-700" };
  }
}

/** /dashboard (docs/api.md §1): repos list + add repo form. */
export default async function DashboardPage() {
  const session = await getSession();
  if (!session) redirect("/signin");
  await ensureDb();
  const repos = await listReposForOwner(session.accountId);
  const hasInFlight = repos.some(
    (r) => r.lastScan?.status === "queued" || r.lastScan?.status === "running",
  );

  return (
    <main className="mx-auto min-h-screen max-w-4xl px-6 py-12">
      {hasInFlight && <LiveRefresh />}
      <header className="mb-10 flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Your repositories</h1>
        <nav className="flex gap-4 text-sm">
          <Link href="/dashboard/settings" className="text-zinc-400 hover:text-white">
            Settings
          </Link>
        </nav>
      </header>

      <section className="mb-10 rounded-xl border border-zinc-800 p-5">
        <h2 className="mb-4 text-sm font-medium text-zinc-300">Add a repository</h2>
        <AddRepoForm />
      </section>

      {repos.length === 0 ? (
        <p className="text-zinc-500">No repositories yet — add one above to start watching for drift.</p>
      ) : (
        <ul className="space-y-3">
          {repos.map((repo) => {
            const badge = statusBadge(repo.lastScan?.status ?? null);
            return (
              <li key={repo.id} className="rounded-xl border border-zinc-800 p-4 transition hover:border-zinc-600">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <Link href={`/dashboard/repos/${repo.id}`} className="font-medium text-zinc-100 hover:text-fuchsia-300">
                      {repo.ghOwner}/{repo.ghName}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                      <span className={`rounded border px-1.5 py-0.5 ${badge.cls}`}>{badge.label}</span>
                      <span className="rounded border border-zinc-700 px-1.5 py-0.5">{repo.plan}</span>
                      <span className="rounded border border-zinc-700 px-1.5 py-0.5 text-rose-300">
                        {repo.openDrifts} open drift{repo.openDrifts === 1 ? "" : "s"}
                      </span>
                      {repo.lastScan && (
                        <span>
                          last scan {new Date(repo.lastScan.startedAt).toISOString().slice(0, 16).replace("T", " ")}
                        </span>
                      )}
                    </div>
                  </div>
                  <StartScanButton repoId={repo.id} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
