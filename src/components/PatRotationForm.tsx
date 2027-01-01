"use client";

import { useState, useTransition } from "react";
import { rotatePat } from "@/actions";

/** Token rotation (docs/api.md /dashboard/settings). */
export default function PatRotationForm() {
  const [pat, setPat] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setMessage(null);
        startTransition(async () => {
          const res = await rotatePat({ ghPat: pat });
          setMessage(res.ok ? "Token updated." : !res.ok && "error" in res ? res.message : "Error");
          if (res.ok) setPat("");
        });
      }}
      className="space-y-3"
    >
      <label htmlFor="rotate-pat" className="block text-sm text-zinc-400">
        Replace GitHub token
      </label>
      <input
        id="rotate-pat"
        type="password"
        value={pat}
        onChange={(e) => setPat(e.target.value)}
        required
        className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-fuchsia-500"
        placeholder="github_pat_… or ghp_…"
      />
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg border border-zinc-600 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-fuchsia-500 disabled:opacity-50"
      >
        {pending ? "Saving…" : "Update token"}
      </button>
      {message && <p className="text-sm text-zinc-400">{message}</p>}
    </form>
  );
}
