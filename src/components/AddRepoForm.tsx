"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addRepo, startScan } from "@/actions";

/** Dashboard "Add repo" + scan trigger (docs/api.md §1 /dashboard). */
export function AddRepoForm() {
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const res = await addRepo({ ghOwner: owner.trim(), ghName: name.trim() });
      if (!res.ok && "error" in res) setError(res.message);
      else {
        setOwner("");
        setName("");
        // The action drains the initial scan synchronously — refresh so the
        // new row shows the finished scan instead of a stale "queued".
        router.refresh();
      }
    });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="gh-owner" className="mb-1 block text-xs text-zinc-400">
          Owner
        </label>
        <input
          id="gh-owner"
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          required
          className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-fuchsia-500"
          placeholder="vercel"
        />
      </div>
      <div>
        <label htmlFor="gh-name" className="mb-1 block text-xs text-zinc-400">
          Repository
        </label>
        <input
          id="gh-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-fuchsia-500"
          placeholder="next.js"
        />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-fuchsia-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-fuchsia-500 disabled:opacity-50"
      >
        {pending ? "Adding…" : "Add repo"}
      </button>
      {error && <p className="w-full text-sm text-red-300">{error}</p>}
    </form>
  );
}

export function StartScanButton({ repoId }: { repoId: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  return (
    <span className="inline-flex items-center gap-2">
      <button
        onClick={(e) => {
          e.preventDefault();
          setError(null);
          startTransition(async () => {
            const res = await startScan({ repoId });
            if (!res.ok && "error" in res) setError(res.message);
            // The action drains synchronously (55s budget) — refresh so the
            // row shows the finished scan and drift count immediately.
            router.refresh();
          });
        }}
        disabled={pending}
        className="rounded-lg border border-zinc-600 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-fuchsia-500 hover:text-white disabled:opacity-50"
      >
        {pending ? "Scanning…" : "Scan now"}
      </button>
      {error && <span className="text-xs text-red-300">{error}</span>}
    </span>
  );
}
