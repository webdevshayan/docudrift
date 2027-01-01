import { describe, it, expect } from "vitest";
import { ExtractCollector } from "@/lib/extract/caps";
import { extractSymbols } from "@/lib/extract/symbols";
import { extractPackageScripts } from "@/lib/extract/symbols/generic";

const collector = () => new ExtractCollector(Date.now() + 60_000);

function extractSyms(path: string, source: string) {
  const c = collector();
  // route through the real index extractor so language dispatch is exercised
  extractSymbols([{ path, bytes: new TextEncoder().encode(source) }], c);
  return c.symbols;
}

const find = (list: Array<{ type: string; name: string }>, type: string, name: string) =>
  list.find((s) => s.type === type && s.name === name);
const typed = (list: Array<{ symbol_type: string; name: string }>) => list.map((s) => ({ type: s.symbol_type, name: s.name }));

describe("Python symbol extractor (docs/extraction.md §2.3)", () => {
  it("captures def, async def, and class with bases", () => {
    const syms = typed(
      extractSyms(
        "app.py",
        [
          "def sync_fn(a, b):",
          "    pass",
          "async def async_fn(x):",
          "    pass",
          "class Client(BaseClient):",
          "    pass",
        ].join("\n"),
      ),
    );
    expect(find(syms, "function", "sync_fn")).toBeDefined();
    expect(find(syms, "function", "async_fn")).toBeDefined();
    expect(find(syms, "class", "Client")).toBeDefined();
  });

  it("de-prioritizes underscore-private defs via the signature hint", () => {
    const list = extractSyms("app.py", "def _internal():\n    pass\n");
    expect(list[0]?.signature_hint).toContain("private");
  });

  it("captures os.environ/os.getenv env reads including from-os-import style", () => {
    const syms = typed(
      extractSyms(
        "app.py",
        [
          "a = os.environ['DB_HOST']",
          "b = os.environ.get('API_KEY')",
          "c = os.getenv('LOG_LEVEL')",
          "d = environ['FROM_OS_IMPORT']",
          "e = getenv('ALSO_BARE')",
        ].join("\n"),
      ),
    );
    for (const name of ["DB_HOST", "API_KEY", "LOG_LEVEL", "FROM_OS_IMPORT", "ALSO_BARE"]) {
      expect(find(syms, "env_read", name), name).toBeDefined();
    }
  });

  it("captures FastAPI routes as METHOD path symbols", () => {
    const syms = typed(
      extractSyms(
        "main.py",
        [
          '@app.get("/items/{id}")',
          'def get_item(id): pass',
          '@router.post("/items")',
          'def create_item(): pass',
          '@app.api_route("/legacy", methods=["GET"])',
          'def legacy(): pass',
        ].join("\n"),
      ),
    );
    expect(find(syms, "route", "GET /items/{id}")).toBeDefined();
    expect(find(syms, "route", "POST /items")).toBeDefined();
    expect(find(syms, "route", "ANY /legacy")).toBeDefined();
  });

  it("captures Flask routes with methods (default GET)", () => {
    const syms = typed(
      extractSyms(
        "app.py",
        [
          '@app.route("/health")',
          "def health(): pass",
          '@app.route("/submit", methods=["POST", "PUT"])',
          "def submit(): pass",
          '@app.post("/flask2")',
          "def flask2(): pass",
        ].join("\n"),
      ),
    );
    expect(find(syms, "route", "GET /health")).toBeDefined();
    expect(find(syms, "route", "POST /submit")).toBeDefined();
    expect(find(syms, "route", "PUT /submit")).toBeDefined();
    expect(find(syms, "route", "POST /flask2")).toBeDefined();
  });
});

describe("Generic symbol extractor (docs/extraction.md §2.4)", () => {
  it("captures argparse flags", () => {
    const syms = typed(
      extractSyms("tool.py", 'parser.add_argument("--verbose", action="store_true")\nparser.add_argument("--count", type=int)'),
    );
    expect(find(syms, "cli_flag", "--verbose")).toBeDefined();
    expect(find(syms, "cli_flag", "--count")).toBeDefined();
  });

  it("captures commander options, commands, and arguments", () => {
    const syms = typed(
      extractSyms("cli.ts", 'program.option("--port <n>", "port")\nprogram.command("scan")\nprogram.argument("<target>")'),
    );
    expect(find(syms, "cli_flag", "--port")).toBeDefined();
    expect(find(syms, "cli_flag", "scan")).toBeDefined();
    expect(find(syms, "cli_flag", "<target>")).toBeDefined();
  });

  it("captures yargs options and click decorators", () => {
    const syms = typed(
      extractSyms(
        "tool.py",
        'yargs.option("depth", {type: "number"})\n@click.option("--count")\n@click.argument("name")',
      ),
    );
    expect(find(syms, "cli_flag", "--count")).toBeDefined();
    expect(find(syms, "cli_flag", "<name>")).toBeDefined();
    expect(find(syms, "cli_flag", "depth")).toBeDefined();
  });

  it("captures package.json scripts with a command hint", () => {
    const c = collector();
    extractPackageScripts(
      "package.json",
      JSON.stringify({ scripts: { dev: "next dev", "build": "next build", deploy: "vercel deploy --prod" } }),
      c,
    );
    const typedList = typed(c.symbols);
    expect(find(typedList, "script", "dev")).toBeDefined();
    expect(find(typedList, "script", "deploy")?.name).toBe("deploy");
    const deploy = c.symbols.find((s) => s.name === "deploy");
    expect(deploy?.signature_hint).toBe("vercel deploy --prod");
  });

  it("ignores malformed package.json silently", () => {
    const c = collector();
    extractPackageScripts("package.json", "{not json", c);
    expect(c.symbols).toHaveLength(0);
  });
});
