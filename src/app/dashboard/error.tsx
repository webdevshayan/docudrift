"use client";

export default function DashboardError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto min-h-screen max-w-4xl px-6 py-12">
      <p className="text-sm text-red-300">Something went wrong loading this page.</p>
      <button onClick={reset} className="mt-3 rounded-lg border border-zinc-600 px-3 py-1.5 text-xs text-zinc-200 hover:border-fuchsia-500">
        Retry
      </button>
    </main>
  );
}
