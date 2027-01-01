"use client";

import { useState, useTransition } from "react";
import { dismissDrift, setThreshold } from "@/actions";

/** Per-drift dismiss + per-repo threshold (docs/api.md §1 repo detail). */
export function DismissDriftButton({ driftId }: { driftId: string }) {
  const [pending, startTransition] = useTransition();
  const [done, setDone] = useState(false);

  if (done) return <span className="text-xs text-zinc-500">dismissed</span>;
  return (
    <button
      onClick={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const res = await dismissDrift({ driftId });
          if (res.ok) setDone(true);
        });
      }}
      disabled={pending}
      className="rounded border border-zinc-600 px-2 py-1 text-xs text-zinc-300 transition hover:border-red-500 hover:text-red-300 disabled:opacity-50"
    >
      {pending ? "…" : "Dismiss"}
    </button>
  );
}

export function ThresholdForm({ repoId, current }: { repoId: string; current: number }) {
  const [value, setValue] = useState(String(current));
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <div className="flex items-center gap-3">
      <label htmlFor="threshold" className="text-sm text-zinc-400">
        Drift threshold
      </label>
      <input
        id="threshold"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-20 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm outline-none focus:border-fuchsia-500"
      />
      <button
        onClick={(e) => {
          e.preventDefault();
          setMessage(null);
          startTransition(async () => {
            const num = Number(value);
            const res = await setThreshold({ repoId, threshold: num });
            setMessage(res.ok ? "Saved — applies to the next scan." : !res.ok && "error" in res ? res.message : "Error");
          });
        }}
        disabled={pending}
        className="rounded-lg border border-zinc-600 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-fuchsia-500 disabled:opacity-50"
      >
        {pending ? "Saving…" : "Save"}
      </button>
      {message && <span className="text-xs text-zinc-400">{message}</span>}
    </div>
  );
}
