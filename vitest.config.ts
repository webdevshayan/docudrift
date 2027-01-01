import { defineConfig } from "vitest/config";
import path from "node:path";

// Vitest chosen over node:test (docs/architecture.md §2 left the runner open):
// TS-native without a separate transpile step, forks pool gives per-file module
// isolation (needed because the DB/LLM singletons are reset per test file via
// __setClientForTests), and the same runner is proven on the beacon project.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // Server-only markers throw outside a react-server bundling context.
      "server-only": path.resolve(import.meta.dirname, "test/helpers/empty-module.ts"),
      "client-only": path.resolve(import.meta.dirname, "test/helpers/empty-module.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    isolate: true,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
