import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import {
  DATABASE_URL,
  DATABASE_AUTH_TOKEN,
  DATABASE_DEGRADED,
} from "@/lib/config/env";
import { ensureSchema } from "./ensureSchema";
import * as schema from "./schema";

/**
 * Singleton libSQL client + Drizzle (docs/architecture.md §2). file: URLs power
 * local dev/CI with zero provisioning; libsql:// runs in production against
 * Turso. Never crashes the process at import — callers await ensureDb() before
 * the first DB touch and convert failures to 503 (docs/api.md).
 */
export type DocuDriftDb = LibSQLDatabase<typeof schema>;

let client: Client | null = null;
let drizzleDb: DocuDriftDb | null = null;
let readyPromise: Promise<Client> | null = null;

export function getClient(): Client {
  if (!client) {
    client = createClient({
      url: DATABASE_URL,
      authToken: DATABASE_URL.startsWith("libsql://") ? DATABASE_AUTH_TOKEN : undefined,
    });
  }
  return client;
}

export function getDb(): DocuDriftDb {
  if (!drizzleDb) {
    drizzleDb = drizzle(getClient(), { schema });
  }
  return drizzleDb;
}

/** Await once before the first DB touch in any entry point. Memoized. */
export function ensureDb(): Promise<Client> {
  if (!readyPromise) {
    readyPromise = (async () => {
      const c = getClient();
      if (DATABASE_URL.startsWith("file:")) {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const filePath = DATABASE_URL.slice("file:".length);
        const dir =
          path.dirname(filePath === "" || filePath === ":memory:" ? "/tmp" : filePath);
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          // already exists or unwritable — the client call will surface it
        }
      }
      await ensureSchema(c);
      return c;
    })();
  }
  return readyPromise;
}

/** True when DATABASE_URL was absent and the file:/tmp fallback is in use. */
export function isDbDegraded(): boolean {
  return DATABASE_DEGRADED;
}

/**
 * Test hook: re-point the singleton at a test client. All engine code goes
 * through getDb()/getClient(), so this makes offline integration tests
 * deterministic (per-file isolated SQLite files).
 */
export function __setClientForTests(c: Client): void {
  client = c;
  drizzleDb = drizzle(c, { schema });
  readyPromise = Promise.resolve(c);
}

export { schema };
