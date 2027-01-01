# Extraction: code symbols and doc claims

The scan pipeline feeds the LLM diff with two structured lists — code symbols and doc claims. Extraction is **AST-lite**: regex + structural heuristics per language. No tree-sitter, no full parser dependency — cheap, dependency-free, and good enough because the diff input is a *list of names*, not an AST.

Shared output types (see docs/data-model.md for persistence):

```ts
type CodeSymbol = {
  symbol_type: 'function' | 'class' | 'export' | 'env_read' | 'route' | 'db_table' | 'cli_flag' | 'script';
  name: string;          // canonical identifier, e.g. "fetchUser", "DB_URL", "/api/scan/run"
  path: string;          // repo-relative, e.g. "src/lib/auth.ts"
  line: number;          // 1-based
  signature_hint: string;// ≤120 chars: params/args glimpse, not a code dump
};

type DocClaim = {
  claim: string;         // normalized claim text, ≤200 chars
  doc_path: string;      // repo-relative, e.g. "README.md"
  doc_line: number;      // 1-based line the claim was found on
  kind: 'env' | 'endpoint' | 'symbol' | 'cli' | 'behavior';
  confidence_hint: number; // 0..1 extractor-side confidence the match is a real claim
};
```

## 1. Caps and budget

Enforced centrally by `lib/extract/caps.ts`; every extractor checks before appending.

| Cap | Value | Rationale |
|---|---|---|
| repo tarball | ≤ 50 MB | GitHub tarball GET; over ⇒ scan fails with clear status |
| files walked | ≤ 2000 files | protect CPU/memory |
| single file | ≤ 500 KB | skip minified/vendor blobs |
| symbols | ≤ 3000 | LLM input size; if exceeded, keep highest-signal symbols (routes, env, exports > internals) and mark `stats_json.truncatedSymbols` |
| claims | ≤ 2000 | same; truncate by doc order, mark `stats_json.truncatedClaims` |
| LLM input payload | ≤ 60 KB JSON | see docs/diff-logic.md |
| whole scan | ≤ 90 s wall-clock | Vercel function limit; deadline-aware loop aborts extraction at deadline and proceeds with what exists |

## 2. Code-symbol extractor (AST-lite)

### 2.1 File selection

- Walk the extracted tarball; **skip**: `node_modules/`, lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`), `dist/`, `build/`, `.next/`, `out/`, `vendor/`, `.git/`, dotfiles except config, files > 500 KB, binary extensions (by extension table + null-byte sniff of first 8KB).
- Language routing by extension: `.js/.jsx/.ts/.tsx/.mjs/.cjs` → javascript.ts; `.py` → python.ts; `package.json` → generic.ts; else skipped (v0: only JS/TS + Python + generic).

### 2.2 JavaScript / TypeScript (`lib/extract/symbols/javascript.ts`)

Regex+structure passes, each with a numbered, anchored pattern:

1. **Functions** — `function name(`, `async function name(`, `const name = (...) =>`, `const name = async (...) =>`, `const name = function`:
   ```
   ^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)
   ^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>?
   ```
2. **Classes** — `(?:export\s+)?(?:abstract\s+)?class\s+(\w+)`; methods captured as `name.method` only for classes explicitly referenced in docs (cheap second pass, else skip).
3. **Exports** — `export (?:const|function|class|default)`, plus named export list `export { a, b, c }` split on commas. Deduped against function/class rows (an exported function is one row: `symbol_type: 'function'`, but flagged in `signature_hint` with `exported`).
4. **Env reads** — the highest-signal symbols:
   - `process.env.X` and `process.env['X']`
   - `import.meta.env.X` (Vite-style)
   - capture the var name only; never capture the value side of `process.env.X = ...`.
5. **Route paths** — Next.js App Router conventions: `app/**/page.tsx` → route from path segments (`app/dashboard/repos/[id]/page.tsx` → `/dashboard/repos/[id]`); `app/**/route.ts|js` → API route, plus explicit `export const GET|POST|PUT|PATCH|DELETE` handlers recorded as separate symbols (`name: "/api/scan/run GET"`); `pages/api/**` and `pages/**` for the pages router; dynamic segments kept as-is.
6. **Drizzle table definitions** — `(\w+)\s*=\s*(?:pgTable|sqliteTable|mysqlTable|libsqlTable)\s*\(\s*['"]([\w./]+)['"]` → symbol `name: "users"` with the SQL name in `signature_hint`; also index/column helper calls are ignored.

### 2.3 Python (`lib/extract/symbols/python.py` equivalent in TS)

1. **Functions/classes**:
   ```
   ^\s*def\s+(\w+)\s*\(        (incl. async def)
   ^\s*class\s+(\w+)           (with optional bases captured into signature_hint)
   ```
   Leading underscore-prefixed names (`_private`) are kept but `confidence_hint`-de-prioritized.
2. **Env reads** — `os.environ[...]`, `os.environ.get('...')`, `os.getenv('...')`; also `environ[...]`/`getenv` after `from os import`.
3. **FastAPI routes** — `@app.(get|post|put|patch|delete|api_route)("...")` and the same on routers (`@router.`): symbol_type `route`, name = method + path (e.g. `"GET /items/{id}"`).
4. **Flask routes** — `@app.route("...", methods=[...])`; `@app.get/post/...` (Flask 2.0 shorthand) handled the same way; default method GET.

### 2.4 Generic (`lib/extract/symbols/generic.ts`)

1. **CLI flags** — arg-parser registration patterns: `argparse` (`add_argument('--verbose', ...)`), `commander` (`.option('--port <n>')`, `.command('scan')`, `.argument(...)`), `yargs` (`.option()`, `.command()`, positional strings in argv destructuring), `click` (`@click.option('--count')`, `@click.command`, `@click.argument`). Output symbol_type `cli_flag`, name = the flag/command as the user would type it (`--port`, `scan`).
2. **package.json scripts** — each `scripts` entry: symbol_type `script`, name = script key, `signature_hint` = first 100 chars of the command string.

### 2.5 Dedup and ordering

Symbols are deduped on `(symbol_type, name, path)`. Ordering for the LLM payload: routes first, then env reads, then db tables, then exports, then functions/classes, then cli_flags, then scripts — highest signal first so truncation under the 3000 cap drops the least useful rows.

## 3. Claim extractor

Input: `README.md` + every `docs/**/*.md` (also `.mdx`). Skips: files > 300 KB, generated dirs (`vendor/docs`, `api-reference/auto`), markdown inside `node_modules`.

Per line (and per code fence block, see below):

1. **Backtick-quoted identifiers** — `` `fetchUser` ``, `` `MyClass.method` ``, `` `add_repo` ``. Matched against the extracted symbol names (exact, then case-insensitive). Multi-part dotted names are also split and checked on the leaf. kind `symbol`.
2. **Env var mentions** —
   - bare `ENV_VAR` style: token matching `^[A-Z][A-Z0-9_]{2,}$` (excluding common stopwords: `TODO`, `NOTE`, `README`, `HTTP`, `JSON`, `URL` unless the code actually reads them — the diff decides), also `ENV_VAR=...` assignment syntax.
   - dotted style: `process.env.X`, `import.meta.env.X` mentioned in prose or fences.
   kind `env`.
3. **Endpoint paths** — markdown links and inline code matching `(GET|POST|PUT|PATCH|DELETE)?\s*/api/[\w\-./:]+` or any path literal starting with `/` inside backticks on a line mentioning HTTP verbs ("POST to `/api/scan/run`"). Also plain `**POST** /api/scan/run` heading patterns. kind `endpoint`.
4. **CLI invocations** — fenced lines starting with `$`, `>`, `npm run x`, `npx x`, `python -m x`, or `docudrift <cmd>` style invocations; also flags mentioned inline (`` `--port` ``). kind `cli`.
5. **Behavioral claims** — harder; conservative heuristics that survive regex: sentences in docs containing "must", "requires", "supports", "defaults to", "by default", "only", "never", "always", "no longer", "deprecated". Each such sentence becomes a `behavior` claim (sentence text, trimmed to 200 chars). This is where the LLM earns its keep; the extractor only nominates candidates.
6. **Code fences** — fenced blocks tagged `bash`/`sh`/`shell` feed the CLI matcher; `ts/js/python` blocks get symbol matching but are *not* treated as code reality — they are claims about usage.

### 3.1 Claim confidence hints

- exact backtick symbol match: 0.9
- endpoint with verb: 0.9; endpoint bare path: 0.7
- env var that also appears in a setup section ("Create a `.env`"): 0.9; bare caps token: 0.6
- CLI fence invocation: 0.8
- behavior sentence: 0.4 (nominated, LLM decides)

### 3.2 Context capture

Each claim keeps its doc_path + doc_line; `claim` is the normalized text (line trimmed, whitespace collapsed; for behavior sentences, the full sentence). No surrounding file content is stored or transmitted — the diff prompt gets `(doc_path, doc_line, claim, kind)` tuples only.

## 4. What is deliberately NOT extracted

- Raw file contents (never leave the worker; never reach the LLM or the PR body).
- Secret values: env *reads* are names only; docs lines matching secret patterns are redacted before storage (docs/security.md §4).
- Test files' symbols (tests describe intent, not shipped behavior — including them floods the diff with false matches): `__tests__/`, `*.test.*`, `*.spec.*`, `tests/`.
