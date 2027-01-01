import type { RepoFile } from "@/lib/github/tarball";
import type { ExtractCollector } from "../caps";
import type { CodeSymbol } from "../types";
import {
  BEHAVIOR_KEYWORDS,
  RE_BACKTICK_TOKEN,
  RE_INLINE_FLAG,
  extractEndpoint,
  extractEnvNames,
  isIdentifierShaped,
  isPlausibleMissingSymbol,
  normalizeCliLine,
  splitSentences,
  symbolMatches,
  symbolNameSet,
} from "./matchers";

/**
 * Claim extractor (docs/extraction.md §3): markdown walk over README.md and
 * the docs/ markdown tree, producing (claim, doc_path, doc_line, kind, hint)
 * tuples. No surrounding file content is stored or transmitted
 * (docs/extraction.md §3.2).
 */

const CLI_FENCE_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "terminal"]);
const CODE_FENCE_LANGS = new Set(["ts", "tsx", "js", "jsx", "javascript", "typescript", "python", "py"]);
const ENV_CONTEXT_WINDOW = 12;
const RE_ENV_CONTEXT = /\.env\b|environment\s+variables?|env\s+file|setup|configuration|getting\s+started/i;

/** README.md at any depth + docs/*.md|*.mdx tree (docs/extraction.md §3). */
export function selectDocFiles(files: RepoFile[]): RepoFile[] {
  return files.filter((f) => {
    if (f.bytes.byteLength > 300 * 1024) return false;
    if (/(^|\/)vendor\/docs\//.test(f.path) || /(^|\/)api-reference\/auto\//.test(f.path)) return false;
    if (/(^|\/)README\.md$/.test(f.path)) return true;
    if (/(^|\/)docs\/.+\.(md|mdx)$/.test(f.path)) return true;
    return false;
  });
}

function normalizeClaim(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function extractClaims(
  docFiles: RepoFile[],
  symbols: CodeSymbol[],
  collector: ExtractCollector,
): void {
  const symbolNames = symbolNameSet(symbols);
  const codeEnvReads = new Set(symbols.filter((s) => s.symbol_type === "env_read").map((s) => s.name));

  for (const file of docFiles) {
    if (collector.outOfTime()) return;
    const content = new TextDecoder().decode(file.bytes);
    const lines = content.split("\n");
    let inFence = false;
    let fenceLang = "";
    const envContext: boolean[] = new Array(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
      if ((lines[i] ?? "").match(RE_ENV_CONTEXT)) {
        for (let j = i; j < Math.min(i + ENV_CONTEXT_WINDOW, lines.length); j++) envContext[j] = true;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      if (collector.outOfTime()) return;
      const rawLine = lines[i] ?? "";
      const lineNo = i + 1;
      const trimmed = rawLine.trim();

      // 6. Fences — toggle state; bash blocks feed the CLI matcher, code
      // blocks get symbol matching only (claims about usage, not reality).
      const fenceMatch = trimmed.match(/^```\s*([\w-]*)/);
      if (fenceMatch) {
        if (!inFence) {
          inFence = true;
          fenceLang = (fenceMatch[1] ?? "").toLowerCase();
        } else {
          inFence = false;
          fenceLang = "";
        }
        continue;
      }

      if (inFence) {
        if (CLI_FENCE_LANGS.has(fenceLang)) {
          const invocation = normalizeCliLine(rawLine);
          if (invocation && /^[$>]/.test(rawLine.trim())) {
            collector.addClaim({
              claim: invocation,
              doc_path: file.path,
              doc_line: lineNo,
              kind: "cli",
              confidence_hint: 0.8,
            });
          } else if (invocation) {
            emitCli(invocation, file.path, lineNo, collector);
          }
        } else if (CODE_FENCE_LANGS.has(fenceLang)) {
          emitSymbolUsage(rawLine, file.path, lineNo, symbolNames, collector, true);
        }
        continue;
      }

      if (!trimmed) continue;

      // 1. Backticked identifiers
      emitSymbolUsage(rawLine, file.path, lineNo, symbolNames, collector, false);

      // 2. Env var mentions
      const envNames = extractEnvNames(rawLine, codeEnvReads);
      for (const _name of envNames) {
        // One env claim per line; the deterministic pass re-derives var names
        // from the claim text (docs/diff-logic.md §5).
        collector.addClaim({
          claim: normalizeClaim(rawLine),
          doc_path: file.path,
          doc_line: lineNo,
          kind: "env",
          confidence_hint: envContext[i] ? 0.9 : 0.6,
        });
        break; // one env claim per line; deterministic pass re-derives names
      }

      // 3. Endpoint paths
      const endpoint = extractEndpoint(rawLine);
      if (endpoint) {
        collector.addClaim({
          claim: normalizeClaim(rawLine),
          doc_path: file.path,
          doc_line: lineNo,
          kind: "endpoint",
          confidence_hint: endpoint.method ? 0.9 : 0.7,
        });
      }

      // 4. CLI invocations (non-fenced: npm run x / npx x / python -m x / flags)
      emitCli(rawLine, file.path, lineNo, collector);

      // 5. Behavioral claims (nominated; the LLM decides — docs §3.5)
      for (const sentence of splitSentences(rawLine)) {
        if (!BEHAVIOR_KEYWORDS.test(sentence)) continue;
        if (sentence.length < 12) continue;
        collector.addClaim({
          claim: normalizeClaim(sentence),
          doc_path: file.path,
          doc_line: lineNo,
          kind: "behavior",
          confidence_hint: 0.4,
        });
      }
    }
  }
}

function emitSymbolUsage(
  line: string,
  docPath: string,
  lineNo: number,
  symbolNames: Set<string>,
  collector: ExtractCollector,
  inCodeFence: boolean,
): void {
  const tokens: string[] = [];
  for (const m of line.matchAll(RE_BACKTICK_TOKEN)) {
    if (m[1]) tokens.push(m[1]);
  }
  if (inCodeFence) {
    // ts/js/python fences: bare identifiers that match documented symbols are
    // usage claims (no backticks there).
    for (const m of line.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[\w$]+)*)\b/g)) {
      if (m[1] && isIdentifierShaped(m[1]) && symbolMatches(m[1], symbolNames)) tokens.push(m[1]);
    }
  }
  const emitted = new Set<string>();
  for (const token of tokens) {
    if (!isIdentifierShaped(token)) continue;
    if (emitted.has(token)) continue;
    emitted.add(token);
    const matched = symbolMatches(token, symbolNames);
    if (matched) {
      collector.addClaim({
        claim: token,
        doc_path: docPath,
        doc_line: lineNo,
        kind: "symbol",
        confidence_hint: 0.9,
      });
    } else if (!inCodeFence && isPlausibleMissingSymbol(token)) {
      // Unresolved but plausible: nominate for the deterministic
      // "symbol referenced, missing" rule (docs/diff-logic.md §5 row 4).
      collector.addClaim({
        claim: token,
        doc_path: docPath,
        doc_line: lineNo,
        kind: "symbol",
        confidence_hint: 0.5,
      });
    }
  }
}

function emitCli(line: string, docPath: string, lineNo: number, collector: ExtractCollector): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  const isInvocation = /^\s*[$>]/.test(line) || /^(?:npm run|npx|python -m|yarn|pnpm)\b/.test(trimmed);
  if (!isInvocation) {
    // inline flags: `--port` mentions on prose lines
    for (const m of trimmed.matchAll(RE_INLINE_FLAG)) {
      if (m[1]) {
        collector.addClaim({
          claim: m[1],
          doc_path: docPath,
          doc_line: lineNo,
          kind: "cli",
          confidence_hint: 0.8,
        });
      }
    }
    return;
  }
  collector.addClaim({
    claim: normalizeCliLine(trimmed),
    doc_path: docPath,
    doc_line: lineNo,
    kind: "cli",
    confidence_hint: 0.8,
  });
}

/** Convenience: full claims pass over a repo file list. */
export function extractClaimsFromFiles(files: RepoFile[], symbols: CodeSymbol[], collector: ExtractCollector): void {
  const docs = selectDocFiles(files);
  extractClaims(docs, symbols, collector);
}
