"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * Light polling refresh so "queued → running → done" is visible without a
 * manual reload. Renders only while at least one scan is queued/running; the
 * page re-renders server-side on each refresh tick and unmounts this
 * component once no scan is in flight (fixer round: live repo-row status).
 */
export default function LiveRefresh({ intervalMs = 4000 }: { intervalMs?: number }) {
  const router = useRouter();

  useEffect(() => {
    const t = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(t);
  }, [router, intervalMs]);

  return null;
}
