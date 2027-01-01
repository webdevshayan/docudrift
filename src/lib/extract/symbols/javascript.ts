import type { ExtractCollector } from "../caps";
import type { CodeSymbol } from "../types";

/**
 * JS/TS AST-lite symbol extractor (docs/extraction.md §2.2).
 * Regex+structure passes; no full parser dependency.
 */

const RE_FUNCTION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+\*?\s*([A-Za-z_$][\w$]*)/;
const RE_ARROW_FN =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
const RE_FN_EXPR =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/;
const RE_CLASS = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const RE_NAMED_EXPORTS = /^\s*export\s*\{([^}]*)\}/;
const RE_EXPORT_DEFAULT = /^\s*export\s+default\s+(?:class|function|const|let|var)\s+([A-Za-z_$][\w$]*)/;
const RE_ENV_DOT = /process\.env\.([A-Z][A-Z0-9_]*)/g;
const RE_ENV_BRACKET = /process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g;
const RE_ENV_IMPORT_META = /import\.meta\.env\.([A-Z][A-Z0-9_]*)/g;
const RE_DRIZZLE_TABLE =
  /([A-Za-z_$][\w$]*)\s*=\s*(?:pgTable|sqliteTable|mysqlTable|libsqlTable)\s*\(\s*['"]([\w./]+)['"]/;

/** app/**\/page.tsx → route from path segments; dynamic segments kept as-is. */
export function routeFromPagePath(path: string): string | null {
  const m = path.match(/^(?:.*\/)?app\/(?:(.*)\/)?page\.(?:tsx|jsx|ts|js)$/);
  if (!m) return null;
  const seg = m[1] ?? "";
  let route = ("/" + seg).replace(/\/?\((?:[^)]+)\)/g, ""); // drop route groups
  route = route.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return route || "/";
}

/** app/**\/route.ts → API route from path segments. */
export function routeFromApiPath(path: string): string | null {
  const m = path.match(/^(?:.*\/)?app\/(?:(.+)\/)?route\.(?:ts|js)$/);
  if (!m) return null;
  if (m[1] === undefined) return "/";
  return ("/" + m[1]).replace(/\/?\((?:[^)]+)\)/g, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

/** pages/api/** → /api/... ; pages/** → /... (pages router). */
export function routeFromPagesPath(path: string): string | null {
  const m = path.match(/^(?:.*\/)?pages\/(.+)\.(?:tsx|jsx|ts|js)$/);
  if (!m || !m[1]) return null;
  const seg = m[1].replace(/\/?index$/, "");
  const route = "/" + seg;
  return route === "/" ? "/" : route.replace(/\/+$/, "") || "/";
}

export function extractJavascriptSymbols(path: string, source: string, collector: ExtractCollector): void {
  const lines = source.split("\n");

  const push = (s: Omit<CodeSymbol, "path">) => {
    collector.addSymbol({ ...s, path });
  };

  for (let i = 0; i < lines.length; i++) {
    if (collector.outOfTime()) return;
    const line = lines[i] ?? "";
    const lineNo = i + 1;

    // 1. Functions (declarations + arrow/fn-expr consts)
    const fnDecl = line.match(RE_FUNCTION);
    const arrow = line.match(RE_ARROW_FN);
    const fnExpr = line.match(RE_FN_EXPR);
    const isExported = /^\s*export\s/.test(line);
    if (fnDecl?.[1]) {
      push({
        symbol_type: "function",
        name: fnDecl[1],
        line: lineNo,
        signature_hint: clip(hintOf(line), isExported ? "exported" : undefined),
      });
    } else if (arrow?.[1]) {
      push({
        symbol_type: "function",
        name: arrow[1],
        line: lineNo,
        signature_hint: clip(hintOf(line), isExported ? "exported" : undefined),
      });
    } else if (fnExpr?.[1]) {
      push({
        symbol_type: "function",
        name: fnExpr[1],
        line: lineNo,
        signature_hint: clip(hintOf(line), isExported ? "exported" : undefined),
      });
    }

    // 2. Classes
    const cls = line.match(RE_CLASS);
    if (cls?.[1]) {
      push({
        symbol_type: "class",
        name: cls[1],
        line: lineNo,
        signature_hint: clip(hintOf(line), isExported ? "exported" : undefined),
      });
    }

    // 3. Exports — named export lists; export default rows. An exported
    // function/class is ONE row: deduped against function/class rows, flagged
    // in signature_hint with [exported] (docs/extraction.md §2.2).
    const named = line.match(RE_NAMED_EXPORTS);
    if (named?.[1]) {
      for (const part of named[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) {
          if (flagExported(collector, path, name)) continue;
          push({ symbol_type: "export", name, line: lineNo, signature_hint: clip("exported") });
        }
      }
    }
    const exportDefault = line.match(RE_EXPORT_DEFAULT);
    if (exportDefault?.[1]) {
      if (!flagExported(collector, path, exportDefault[1])) {
        push({ symbol_type: "export", name: exportDefault[1], line: lineNo, signature_hint: clip("exported") });
      }
    }

    // 4. Env reads — names only, never the value side of `process.env.X = ...`.
    for (const m of line.matchAll(RE_ENV_DOT)) {
      if (m[1]) push({ symbol_type: "env_read", name: m[1], line: lineNo, signature_hint: clip("env read") });
    }
    for (const m of line.matchAll(RE_ENV_BRACKET)) {
      if (m[1]) push({ symbol_type: "env_read", name: m[1], line: lineNo, signature_hint: clip("env read") });
    }
    for (const m of line.matchAll(RE_ENV_IMPORT_META)) {
      if (m[1]) push({ symbol_type: "env_read", name: m[1], line: lineNo, signature_hint: clip("env read (vite)") });
    }

    // 6. Drizzle table definitions
    const table = line.match(RE_DRIZZLE_TABLE);
    if (table?.[1] && table[2]) {
      push({
        symbol_type: "db_table",
        name: table[1],
        line: lineNo,
        signature_hint: clip(`sql table ${table[2]}`),
      });
    }
  }

  // 5. Route paths — Next.js conventions, from the file path itself.
  const apiRoute = routeFromApiPath(path);
  if (apiRoute) {
    push({ symbol_type: "route", name: apiRoute, line: 1, signature_hint: clip("app router api route") });
    for (let i = 0; i < lines.length; i++) {
      const m = (lines[i] ?? "").match(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\s+|const\s+|let\s+|var\s+)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/);
      if (m?.[1]) {
        push({ symbol_type: "route", name: `${apiRoute} ${m[1]}`, line: i + 1, signature_hint: clip("http handler") });
      }
    }
    return; // route files are routes, not page routes
  }
  const pageRoute = routeFromPagePath(path);
  if (pageRoute) {
    push({ symbol_type: "route", name: pageRoute, line: 1, signature_hint: clip("app router page") });
    return;
  }
  const pagesRoute = routeFromPagesPath(path);
  if (pagesRoute) {
    push({ symbol_type: "route", name: pagesRoute, line: 1, signature_hint: clip("pages router") });
  }
}

function hintOf(line: string): string {
  return line.trim().replace(/\s+/g, " ").slice(0, 120);
}

/**
 * When an export names an already-extracted function/class in the same file,
 * keep the single function/class row and flag it [exported] (docs §2.2).
 * Returns true when deduped.
 */
function flagExported(collector: ExtractCollector, path: string, name: string): boolean {
  const existing = collector.symbols.find(
    (s) => s.path === path && s.name === name && (s.symbol_type === "function" || s.symbol_type === "class"),
  );
  if (!existing) return false;
  if (!existing.signature_hint.includes("exported")) {
    existing.signature_hint = `${existing.signature_hint} [exported]`.slice(0, 120);
  }
  return true;
}

function clip(hint: string, flag?: string): string {
  const full = flag ? `${hint} [${flag}]`.slice(0, 120) : hint.slice(0, 120);
  return full;
}
