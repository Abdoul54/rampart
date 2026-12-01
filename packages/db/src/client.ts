import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema/index.ts";

export const IN_MEMORY = ":memory:";

export function createDb(path: string) {
  if (path !== IN_MEMORY) {
    // The DB holds password hashes and sessions: keep the directory private.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  if (path !== IN_MEMORY) {
    // SQLite gives the -wal/-shm files the same mode as the main file.
    chmodSync(path, 0o600);
  }

  return drizzle({ client: sqlite, schema });
}

export type Db = ReturnType<typeof createDb>;
