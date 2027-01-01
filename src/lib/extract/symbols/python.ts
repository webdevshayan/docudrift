import type { ExtractCollector } from "../caps";
import type { CodeSymbol } from "../types";

/**
 * Python AST-lite symbol extractor (docs/extraction.md §2.3).
 * def/class (incl. async def), os.environ/getenv reads,
 * FastAPI + Flask route decorators.
 */

const RE_DEF = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)/;
const RE_CLASS = /^\s*class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?/;
const RE_ENV_BRACKET = /os\.environ\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g;
const RE_ENV_GET = /os\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
const RE_ENV_GETENV = /os\.getenv\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
// environ[...] / getenv(...) after `from os import ...`
const RE_BARE_ENV_BRACKET = /\benviron\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g;
const RE_BARE_GETENV = /\bgetenv\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
// FastAPI: @app.get("...") / @router.post("...") / @app.api_route("...")
const RE_FASTAPI_ROUTE = /^\s*@(\w+)\.(get|post|put|patch|delete|api_route)\(\s*['"]([^'"]+)['"]/;
// Flask: @app.route("...", methods=[...]) — default GET.
const RE_FLASK_ROUTE = /^\s*@(\w+)\.route\(\s*['"]([^'"]+)['"]/;
const RE_FLASK_METHODS = /methods\s*=\s*\[([^\]]*)\]/;

export function extractPythonSymbols(path: string, source: string, collector: ExtractCollector): void {
  const lines = source.split("\n");
  const push = (s: Omit<CodeSymbol, "path">) => collector.addSymbol({ ...s, path });

  for (let i = 0; i < lines.length; i++) {
    if (collector.outOfTime()) return;
    const line = lines[i] ?? "";
    const lineNo = i + 1;

    const def = line.match(RE_DEF);
    if (def?.[1]) {
      const isPrivate = def[1].startsWith("_");
      push({
        symbol_type: "function",
        name: def[1],
        line: lineNo,
        signature_hint: clip(`def ${def[1]}(${def[2] ?? ""}`, isPrivate ? "private" : undefined),
      });
    }

    const cls = line.match(RE_CLASS);
    if (cls?.[1]) {
      push({
        symbol_type: "class",
        name: cls[1],
        line: lineNo,
        signature_hint: clip(cls[2] ? `class ${cls[1]}(${cls[2].trim()})` : `class ${cls[1]}`),
      });
    }

    for (const re of [RE_ENV_BRACKET, RE_ENV_GET, RE_ENV_GETENV, RE_BARE_ENV_BRACKET, RE_BARE_GETENV]) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        if (m[1]) push({ symbol_type: "env_read", name: m[1], line: lineNo, signature_hint: clip("env read") });
      }
    }

    const fast = line.match(RE_FASTAPI_ROUTE);
    if (fast?.[2] && fast[3]) {
      const method = fast[2] === "api_route" ? "ANY" : fast[2].toUpperCase();
      push({ symbol_type: "route", name: `${method} ${fast[3]}`, line: lineNo, signature_hint: clip("fastapi route") });
      continue;
    }

    const flask = line.match(RE_FLASK_ROUTE);
    if (flask?.[2]) {
      let methods = ["GET"];
      // methods=[...] sits on the decorator line or the lines immediately
      // below it — stop at the next decorator so route/method pairs don't leak.
      const window: string[] = [line];
      for (let j = i + 1; j < Math.min(i + 3, lines.length); j++) {
        const nxt = lines[j] ?? "";
        if (/^\s*@/.test(nxt)) break;
        window.push(nxt);
      }
      const methodsMatch = window.join(" ").match(RE_FLASK_METHODS);
      if (methodsMatch?.[1]) {
        const parsed = methodsMatch[1]
          .split(",")
          .map((s) => s.trim().replace(/['"]/g, "").toUpperCase())
          .filter(Boolean);
        if (parsed.length > 0) methods = parsed;
      }
      for (const method of methods) {
        push({ symbol_type: "route", name: `${method} ${flask[2]}`, line: lineNo, signature_hint: clip("flask route") });
      }
    }
  }
}

function clip(hint: string, flag?: string): string {
  const full = flag ? `${hint} [${flag}]` : hint;
  return full.slice(0, 120);
}
