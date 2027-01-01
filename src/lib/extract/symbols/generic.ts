import type { ExtractCollector } from "../caps";
import type { CodeSymbol } from "../types";

/**
 * Generic symbol extractor (docs/extraction.md §2.4):
 * CLI flags from arg-parser registration patterns
 * (argparse/commander/yargs/click) and package.json scripts.
 */

// argparse: add_argument('--verbose', ...) — also positional args.
const RE_ARGPARSE = /add_argument\(\s*['"]((?:-{1,2})?[\w-]+)['"]/g;
// commander: .option('--port <n>') / .command('scan') / .argument('<x>')
const RE_COMMANDER_OPTION = /\.option\(\s*['"](-{1,2}[\w-]+)(?:\s+[^'"]*)?['"]/g;
const RE_COMMANDER_COMMAND = /\.command\(\s*['"]([\w-]+)['"]/g;
const RE_COMMANDER_ARGUMENT = /\.argument\(\s*['"]<([\w-]+)>['"]/g;
// yargs: .option('port', {...}) / .command('scan <dir>')
const RE_YARGS_OPTION = /\.option\(\s*['"]([\w-]+)['"]/g;
const RE_YARGS_COMMAND = /\.command\(\s*['"]([\w-]+)(?:\s+[^'"]*)?['"]/g;
// click: @click.option('--count' ...) / @click.argument('name') / @click.command
const RE_CLICK_OPTION = /@click\.option\(\s*['"](-{1,2}[\w-]+)['"]/g;
const RE_CLICK_ARGUMENT = /@click\.argument\(\s*['"]([\w-]+)['"]/g;

export function extractGenericSymbols(path: string, source: string, collector: ExtractCollector): void {
  const push = (s: Omit<CodeSymbol, "path">) => collector.addSymbol({ ...s, path });

  const matchers: Array<{ re: RegExp; kind: "flag" | "command" | "argument" }> = [
    { re: RE_ARGPARSE, kind: "flag" },
    { re: RE_COMMANDER_OPTION, kind: "flag" },
    { re: RE_COMMANDER_COMMAND, kind: "command" },
    { re: RE_COMMANDER_ARGUMENT, kind: "argument" },
    { re: RE_YARGS_OPTION, kind: "flag" },
    { re: RE_YARGS_COMMAND, kind: "command" },
    { re: RE_CLICK_OPTION, kind: "flag" },
    { re: RE_CLICK_ARGUMENT, kind: "argument" },
  ];

  for (const { re, kind } of matchers) {
    re.lastIndex = 0;
    for (const m of source.matchAll(re)) {
      if (collector.outOfTime()) return;
      const raw = m[1];
      if (!raw) continue;
      // Name as the user would type it: --port, scan, <dir>
      const name = kind === "argument" ? `<${raw}>` : raw;
      // Track the line for the first occurrence of this pattern match.
      const before = source.slice(0, m.index ?? 0);
      const line = before.split("\n").length;
      push({
        symbol_type: "cli_flag",
        name,
        line,
        signature_hint: clip(`${kind} ${name}`),
      });
    }
  }
}

/**
 * package.json scripts → one `script` symbol per entry
 * (docs/extraction.md §2.4). Parsed structurally, not by regex soup.
 */
export function extractPackageScripts(path: string, packageJsonRaw: string, collector: ExtractCollector): void {
  let parsed: { scripts?: Record<string, unknown> };
  try {
    parsed = JSON.parse(packageJsonRaw) as { scripts?: Record<string, unknown> };
  } catch {
    return; // malformed package.json — skip silently, extraction continues
  }
  const scripts = parsed.scripts;
  if (!scripts || typeof scripts !== "object") return;
  for (const [key, value] of Object.entries(scripts)) {
    if (collector.outOfTime()) return;
    if (typeof value !== "string") continue;
    collector.addSymbol({
      symbol_type: "script",
      name: key,
      path,
      line: 1,
      signature_hint: value.slice(0, 100),
    });
  }
}

function clip(hint: string): string {
  return hint.slice(0, 120);
}
