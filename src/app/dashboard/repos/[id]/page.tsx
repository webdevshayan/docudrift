import Link from "next/link";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/security/auth";
import { ensureDb } from "@/lib/db/client";
import { getRepoForOwner, listScansForOwner, listDriftsForOwner } from "@/lib/db/repo";
import { safeParseStats } from "@/lib/db/repo";
import { getConfigForRepo } from "@/lib/db/repo";
import { DismissDriftButton, ThresholdForm } from "@/components/DriftControls";

export const dynamic = "force-dynamic";
// startScan drains synchronously in this segment (55s budget).
export const maxDuration = 60;


// Auth-gated surface — never indexed (docs/perf-seo-review.md §SEO).
export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * /dashboard/repos/{id} (docs/api.md §1): scan history + drifts table +
 * dismiss + threshold. Foreign ids 404, never 403 (docs/security.md §7).
 */
export default async function RepoDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) redirect("/signin");
  const { id } = await params;
  await ensureDb();

  const repo = await getRepoForOwner(session.accountId, id);
  if (!repo) notFound();

  const scans = await listScansForOwner(session.accountId, id);
  const cfg = await getConfigForRepo(id);
  const threshold = cfg?.threshold ?? 0.7;
  const latest = scans[0] ?? null;
  const drifts = latest ? await listDriftsForOwner(session.accountId, id, latest.id) : [];

  return (
    <main className="mx-auto min-h-screen max-w-5xl px-6 py-12">
      <header className="mb-8">
        <Link href="/dashboard" className="text-sm text-zinc-400 hover:text-white">
          ← All repositories
        </Link>
        <h1 className="mt-3 text-2xl font-semibold">
          {repo.ghOwner}/{repo.ghName}
        </h1>
        <p className="mt-1 text-sm text-zinc-500">
          default branch <code>{repo.defaultBranch}</code> · plan {repo.plan}
        </p>
      </header>

      <section className="mb-8 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 p-5">
        <ThresholdForm repoId={repo.id} current={threshold} />
        <p className="text-xs text-zinc-500">Only drifts at or above the threshold become PRs. Applies to the next scan.</p>
      </section>

      <section className="mb-10">
        <h2 className="mb-3 text-sm font-medium text-zinc-300">Scan history</h2>
        {scans.length === 0 ? (
          <p className="text-sm text-zinc-500">No scans yet.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-zinc-500">
              <tr>
                <th className="py-2 pr-4">Started</th>
                <th className="py-2 pr-4">Status</th>
                <th className="py-2 pr-4">Symbols</th>
                <th className="py-2 pr-4">Claims</th>
                <th className="py-2 pr-4">Stats</th>
              </tr>
            </thead>
            <tbody>
              {scans.map((s) => (
                <tr key={s.id} className="border-t border-zinc-800">
                  <td className="py-2 pr-4 text-zinc-300">{new Date(s.startedAt).toISOString().slice(0, 16).replace("T", " ")}</td>
                  <td className="py-2 pr-4">{s.status}</td>
                  <td className="py-2 pr-4">{s.symbolsCount}</td>
                  <td className="py-2 pr-4">{s.claimsCount}</td>
                  <td className="py-2 pr-4 text-xs text-zinc-500">
                    {Object.keys(safeParseStats(s.statsJson)).join(", ") || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-sm font-medium text-zinc-300">
          Drifts{latest ? ` — scan ${latest.id}` : ""}
        </h2>
        {!latest || drifts.length === 0 ? (
          <p className="text-sm text-zinc-500">
            {latest ? "No drifts found in the latest scan." : "Run a scan to see drifts."}
          </p>
        ) : (
          <ul className="space-y-3">
            {drifts.map((d) => {
              const belowThreshold = d.confidence < threshold;
              return (
                <li key={d.id} className="rounded-xl border border-zinc-800 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm text-zinc-100">{d.claim}</p>
                      <p className="mt-1 text-xs text-zinc-400">
                        {d.docPath}:{d.docLine} · {d.category} · confidence {d.confidence.toFixed(2)}
                        {d.codePath ? ` · code: ${d.codePath}:${d.codeLine ?? "?"}` : ""}
                        {belowThreshold ? " · below threshold (no PR)" : ""}
                      </p>
                      <p className="mt-2 text-xs text-zinc-500">
                        <span className="text-zinc-300">reality:</span> {d.codeReality}
                      </p>
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs text-fuchsia-300">proposed fix</summary>
                        <pre className="mt-2 max-w-2xl overflow-x-auto whitespace-pre-wrap rounded-lg bg-zinc-900 p-3 text-xs text-zinc-300">
                          {d.proposedFix}
                        </pre>
                      </details>
                      {d.prUrl && (
                        <p className="mt-2 text-xs">
                          <a href={d.prUrl} className="text-emerald-300 hover:underline" target="_blank" rel="noreferrer">
                            PR #{d.prNumber}
                          </a>
                        </p>
                      )}
                    </div>
                    <div className="flex flex-col items-end gap-2">
                      <span
                        className={`rounded border px-1.5 py-0.5 text-xs ${
                          d.status === "pr_created"
                            ? "border-emerald-800 text-emerald-300"
                            : d.status === "dismissed"
                              ? "border-zinc-700 text-zinc-500"
                              : "border-amber-800 text-amber-300"
                        }`}
                      >
                        {d.status}
                      </span>
                      {d.status === "open" && <DismissDriftButton driftId={d.id} />}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}
