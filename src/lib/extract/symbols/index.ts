import type { RepoFile } from "@/lib/github/tarball";
import { dedupeSymbols, type ExtractCollector } from "../caps";
import { extractJavascriptSymbols } from "./javascript";
import { extractPythonSymbols } from "./python";
import { extractGenericSymbols, extractPackageScripts } from "./generic";

/**
 * Code-symbol extractor entry point (docs/extraction.md §2). Language routing
 * by extension: .js/.jsx/.ts/.tsx/.mjs/.cjs → javascript, .py → python,
 * package.json → generic scripts; everything else skipped in v0.
 */
export function extractSymbols(files: RepoFile[], collector: ExtractCollector): void {
  for (const file of files) {
    if (collector.outOfTime()) return;
    if (file.path === "package.json" || file.path.endsWith("/package.json")) {
      extractPackageScripts(file.path, new TextDecoder().decode(file.bytes), collector);
      continue;
    }
    if (isJsTsPath(file.path)) {
      const src = new TextDecoder().decode(file.bytes);
      extractJavascriptSymbols(file.path, src, collector);
      // commander/yargs CLI registrations live in JS/TS files too (docs §2.4)
      extractGenericSymbols(file.path, src, collector);
      continue;
    }
    if (isPythonPath(file.path)) {
      extractPythonSymbols(file.path, new TextDecoder().decode(file.bytes), collector);
      // argparse/click CLI registrations live in Python files too (docs §2.4)
      extractGenericSymbols(file.path, new TextDecoder().decode(file.bytes), collector);
      continue;
    }
    // Other recognized languages only feed the generic CLI matcher (click
    // decorators live in .py files which are handled above; argparse in .py
    // too). Plain-text config files get the generic pass.
    if (/\.(sh|bash|yml|yaml|toml)$/.test(file.path)) {
      extractGenericSymbols(file.path, new TextDecoder().decode(file.bytes), collector);
    }
  }
}

export function isJsTsPath(path: string): boolean {
  return /\.(jsx?|tsx?|mjs|cjs)$/.test(path);
}

export function isPythonPath(path: string): boolean {
  return /\.py$/.test(path);
}

/** Dedup + payload ordering in one call (docs/extraction.md §2.5). */
export function finalizeSymbols(collector: ExtractCollector): ReturnType<typeof dedupeSymbols> {
  return dedupeSymbols(collector.symbols);
}
