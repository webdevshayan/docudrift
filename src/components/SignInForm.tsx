"use client";

import { useState, useTransition } from "react";
import { signin } from "@/actions";

/**
 * Sign-in form (docs/api.md §1): the only client code on /signin — form state.
 * Posts the server action; scope guidance per docs/security.md §2.
 */
export default function SignInForm() {
  const [email, setEmail] = useState("");
  const [pat, setPat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const res = await signin({ email, ghPat: pat });
      if (!res.ok && "error" in res) setError(res.message);
    });
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div>
        <label htmlFor="email" className="mb-1 block text-sm text-zinc-400">
          Email
        </label>
        <input
          id="email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-fuchsia-500"
          placeholder="you@example.com"
        />
      </div>
      <div>
        <label htmlFor="pat" className="mb-1 block text-sm text-zinc-400">
          GitHub personal access token
        </label>
        <input
          id="pat"
          type="password"
          required
          value={pat}
          onChange={(e) => setPat(e.target.value)}
          className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-fuchsia-500"
          placeholder="github_pat_… or ghp_…"
        />
        <p className="mt-2 text-xs leading-relaxed text-zinc-500">
          Use a fine-grained PAT with <span className="text-zinc-300">Contents: Read &amp; write</span> and{" "}
          <span className="text-zinc-300">Pull requests: Read &amp; write</span> — nothing else. Classic <code>repo</code>{" "}
          scope is accepted in beta. The token is encrypted at rest and never leaves the server except to call GitHub.
        </p>
      </div>
      {error && <p className="rounded-lg border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">{error}</p>}
      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-lg bg-fuchsia-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-fuchsia-500 disabled:opacity-50"
      >
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
