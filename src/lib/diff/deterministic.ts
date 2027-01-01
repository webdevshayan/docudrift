import type { CodeSymbol, DocClaim, DriftCandidate } from "@/lib/extract/types";
import {
  extractCliRefs,
  extractEndpoint,
  extractEnvNames,
  symbolMatches,
  symbolNameSet,
} from "@/lib/extract/claims/matchers";

/**
 * Deterministic fallback pass (docs/diff-logic.md §5) — the six exact-match
 * rules, run on EVERY scan (LLM unavailable or not). Behavior claims are not
 * deterministically drift-able; they are counted and reported in stats.
 */

export type DeterministicResult = {
  drifts: DriftCandidate[];
  behaviorPending: number;
};

export function runDeterministicPass(symbols: CodeSymbol[], claims: DocClaim[]): DeterministicResult {
  const drifts: DriftCandidate[] = [];
  const seen = new Set<string>();
  let behaviorPending = 0;

  const symbolNames = symbolNameSet(symbols);
  const envReads = symbols.filter((s) => s.symbol_type === "env_read");
  const routes = symbols.filter((s) => s.symbol_type === "route");
  const cliFlags = new Set(symbols.filter((s) => s.symbol_type === "cli_flag").map((s) => s.name));
  const scripts = new Set(symbols.filter((s) => s.symbol_type === "script").map((s) => s.name));

  const push = (d: DriftCandidate, key: string) => {
    const dedupKey = `${d.category}\u0000${d.doc_path ?? ""}\u0000${d.doc_line ?? 0}\u0000${d.code_reality}`;
    if (seen.has(key) || seen.has(dedupKey)) return;
    seen.add(key);
    seen.add(dedupKey);
    drifts.push(d);
  };

  // Route lookup: names are "/api/x" or "/api/x GET".
  const routesByPath = new Map<string, Array<{ symbol: CodeSymbol; method?: string }>>();
  for (const r of routes) {
    const spaceIdx = r.name.lastIndexOf(" ");
    const looksLikeVerb =
      spaceIdx > 0 && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ANY)$/i.test(r.name.slice(spaceIdx + 1));
    const path = looksLikeVerb ? r.name.slice(0, spaceIdx) : r.name;
    const method = looksLikeVerb ? r.name.slice(spaceIdx + 1).toUpperCase() : undefined;
    const list = routesByPath.get(path) ?? [];
    list.push({ symbol: r, method });
    routesByPath.set(path, list);
  }

  for (const claim of claims) {
    switch (claim.kind) {
      case "env": {
        // Rule 1: env documented, never read (case-sensitive exact, docs §5).
        for (const name of extractEnvNames(claim.claim)) {
          const read = envReads.some((s) => s.name === name);
          if (read) continue;
          push(
            {
              doc_claim: claim.claim,
              code_reality: `No \`${name}\` env read exists in the scanned code.`,
              confidence: 0.9,
              proposed_fix: `Remove the \`${name}\` mention from ${claim.doc_path} line ${claim.doc_line} — no code path reads \`${name}\`.`,
              category: "env",
              doc_path: claim.doc_path,
              doc_line: claim.doc_line,
              source: "deterministic",
            },
            `env-missing\u0000${name}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
          );
        }
        break;
      }
      case "endpoint": {
        const ref = extractEndpoint(claim.claim);
        if (!ref) break;
        const matches = routesByPath.get(ref.path);
        if (!matches || matches.length === 0) {
          // Rule 2: endpoint documented, no route.
          const existing = [...routesByPath.keys()].slice(0, 5);
          push(
            {
              doc_claim: claim.claim,
              code_reality: `No route matches \`${ref.path}\` in the scanned code.${existing.length ? ` Existing routes include: ${existing.join(", ")}.` : ""}`,
              confidence: 0.9,
              proposed_fix: `Remove or correct the \`${ref.path}\` reference at ${claim.doc_path}:${claim.doc_line} — no route file matches \`${ref.path}\`.`,
              category: "endpoint",
              doc_path: claim.doc_path,
              doc_line: claim.doc_line,
              source: "deterministic",
            },
            `endpoint-missing\u0000${ref.path}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
          );
        } else if (ref.method && !matches.some((m) => m.method === ref.method || m.method === "ANY")) {
          // Rule 3: endpoint exists, wrong verb. Cite the method-specific
          // route symbol when one exists (better evidence than the bare path).
          const registered = matches.map((m) => m.method ?? "ANY").join(", ");
          const first = matches.find((m) => m.method) ?? matches[0];
          if (first) {
            push(
              {
                doc_claim: claim.claim,
                code_reality: `\`${ref.path}\` exists but is registered for ${registered}, not ${ref.method}.`,
                confidence: 0.8,
                proposed_fix: `Update the HTTP method for \`${ref.path}\` at ${claim.doc_path}:${claim.doc_line} — the code registers ${registered} for this path (${first.symbol.path}:${first.symbol.line}).`,
                category: "endpoint",
                doc_path: claim.doc_path,
                doc_line: claim.doc_line,
                code_path: first.symbol.path,
                code_line: first.symbol.line,
                source: "deterministic",
              },
              `endpoint-verb\u0000${ref.path}\u0000${ref.method}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
            );
          }
        }
        break;
      }
      case "symbol": {
        // Rule 4: symbol referenced, missing (exact, then case-insensitive;
        // dotted-part/leaf matches count as present).
        const name = claim.claim.trim();
        if (symbolMatches(name, symbolNames)) break;
        push(
          {
            doc_claim: claim.claim,
            code_reality: `No symbol named \`${name}\` exists in the scanned code.`,
            confidence: 0.85,
            proposed_fix: `Remove or update the \`${name}\` reference at ${claim.doc_path}:${claim.doc_line} — no symbol named \`${name}\` exists in the scanned code.`,
            category: "symbol",
            doc_path: claim.doc_path,
            doc_line: claim.doc_line,
            source: "deterministic",
          },
          `symbol-missing\u0000${name}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
        );
        break;
      }
      case "cli": {
        const refs = extractCliRefs(claim.claim, scripts);
        for (const ref of refs) {
          if (ref.kind === "flag") {
            // Rule 5: CLI flag missing.
            if (cliFlags.has(ref.name)) continue;
            push(
              {
                doc_claim: claim.claim,
                code_reality: `No CLI flag \`${ref.name}\` is registered in the scanned code.`,
                confidence: 0.85,
                proposed_fix: `Remove the \`${ref.name}\` flag at ${claim.doc_path}:${claim.doc_line} — no CLI flag \`${ref.name}\` is registered.`,
                category: "cli",
                doc_path: claim.doc_path,
                doc_line: claim.doc_line,
                source: "deterministic",
              },
              `cli-flag\u0000${ref.name}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
            );
          } else if (ref.kind === "script") {
            // Rule 6: script missing.
            if (scripts.has(ref.name)) continue;
            push(
              {
                doc_claim: claim.claim,
                code_reality: `No script \`${ref.name}\` exists in package.json.`,
                confidence: 0.9,
                proposed_fix: `Remove or correct \`npm run ${ref.name}\` at ${claim.doc_path}:${claim.doc_line} — no script \`${ref.name}\` exists in package.json.`,
                category: "cli",
                doc_path: claim.doc_path,
                doc_line: claim.doc_line,
                source: "deterministic",
              },
              `cli-script\u0000${ref.name}\u0000${claim.doc_path}\u0000${claim.doc_line}`,
            );
          }
          // command refs (binary names) are not deterministically drift-able.
        }
        break;
      }
      case "behavior": {
        // Not deterministically drift-able (docs/diff-logic.md §5).
        behaviorPending += 1;
        break;
      }
    }
  }

  return { drifts, behaviorPending };
}
