import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
});

export const scanResults = sqliteTable("scan_results", {
  id: text("id").primaryKey(),
});
