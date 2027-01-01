import Link from "next/link";
import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site";

/** Landing metadata (docs/perf-seo-review.md §SEO): the only indexable page —
 * full title/description/canonical/og/twitter set, absolute canonical URL. */
export const metadata: Metadata = {
  title: "DocuDrift — docs that drift get fixed",
  description:
    "DocuDrift scans your documentation against your actual code, finds drift, and opens PRs that fix it. Never auto-merged.",
  alternates: { canonical: `${SITE_URL}/` },
  openGraph: {
    type: "website",
    url: `${SITE_URL}/`,
    siteName: "DocuDrift",
    title: "DocuDrift — docs that drift get fixed",
    description:
      "Scans docs against code, finds drift, opens PRs that fix it. High-confidence only, never auto-merged.",
  },
  twitter: {
    card: "summary",
    title: "DocuDrift — docs that drift get fixed",
    description:
      "Scans docs against code, finds drift, opens PRs that fix it. High-confidence only, never auto-merged.",
  },
};

/** Landing (docs/api.md §1): static RSC, pitch + one CTA to /signin. */
export default function LandingPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-16">
      <p className="mb-3 text-sm font-medium uppercase tracking-widest text-fuchsia-400">docudrift</p>
      <h1 className="text-4xl font-semibold leading-tight sm:text-5xl">
        Docs rot. Code moves. <span className="text-fuchsia-400">READMEs don&apos;t.</span>
      </h1>
      <p className="mt-6 text-lg leading-relaxed text-zinc-300">
        DocuDrift scans a repository&apos;s documentation (README.md, docs/**/*.md) against its actual code, and finds
        the places where docs claim things the code no longer does — env vars that are never read, endpoints that
        don&apos;t exist, symbols that were renamed, CLI flags that vanished. Then it opens PRs with the fixes.
      </p>
      <ul className="mt-8 space-y-2 text-zinc-400">
        <li>- High-confidence drifts only (threshold 0.7 by default, tunable per repo)</li>
        <li>- Structured extraction — raw file contents never leave your repo</li>
        <li>- Every fix lands as a pull request labeled <code className="text-zinc-300">docudrift</code> — never auto-merged</li>
      </ul>
      <div className="mt-10">
        <Link
          href="/signin"
          className="inline-flex items-center rounded-lg bg-fuchsia-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-fuchsia-500"
        >
          Get started →
        </Link>
      </div>
    </main>
  );
}
