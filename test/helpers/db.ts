import { createClient, type Client } from "@libsql/client";
import { rmSync } from "node:fs";

/** Fresh per-test SQLite file DB with the full idempotent schema applied. */
export async function initTestDb(name: string): Promise<Client> {
  const { ensureSchema } = await import("@/lib/db/ensureSchema");
  const { __setClientForTests } = await import("@/lib/db/client");
  const file = `/tmp/docudrift-test-${name}-${process.pid}.db`;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      rmSync(file + suffix);
    } catch {
      // not present
    }
  }
  const client = createClient({ url: `file:${file}` });
  await ensureSchema(client);
  __setClientForTests(client);
  return client;
}
