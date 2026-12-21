import { Database } from "bun:sqlite";
import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "../core/log.ts";
import m0001 from "./migrations/0001_init.sql" with { type: "text" };

/** Ordered migrations; index + 1 is the `user_version` each one produces. Append only. */
export const MIGRATIONS: readonly string[] = [m0001];
export const SCHEMA_VERSION = MIGRATIONS.length;

const PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA foreign_keys = ON",
  "PRAGMA busy_timeout = 5000",
  "PRAGMA temp_store = MEMORY",
  "PRAGMA mmap_size = 268435456",
];

export class SchemaTooNewError extends Error {
  constructor(readonly found: number) {
    super(`database schema v${found} is newer than this wv (v${SCHEMA_VERSION}); upgrade wv`);
    this.name = "SchemaTooNewError";
  }
}

export function userVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

/** Apply pending migrations, each in its own transaction together with its `user_version` bump. */
export function migrate(db: Database): { from: number; to: number } {
  const from = userVersion(db);
  if (from > SCHEMA_VERSION) throw new SchemaTooNewError(from);
  for (let v = from; v < SCHEMA_VERSION; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return { from, to: SCHEMA_VERSION };
}

export interface OpenDbOptions {
  log: Logger;
  /** Run `PRAGMA quick_check` and move a corrupt file aside (PLAN §23). Default true. */
  check?: boolean;
  readonly?: boolean;
}

function configure(db: Database) {
  for (const p of PRAGMAS) db.run(p);
}

function quickCheck(db: Database): string {
  const rows = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
  return rows.map((r) => r.quick_check).join("; ");
}

export function openDb(file: string, opts: OpenDbOptions): Database {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (opts.readonly) {
    const db = new Database(file, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    return db;
  }
  let db = new Database(file, { create: true, strict: true });
  if (opts.check !== false && file !== ":memory:") {
    let result: string;
    try {
      result = quickCheck(db);
    } catch (e) {
      result = (e as Error).message;
    }
    if (result !== "ok") {
      db.close();
      const backup = `${file}.corrupt-${Date.now()}`;
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          renameSync(file + suffix, backup + suffix);
        } catch {
          // -wal/-shm may not exist.
        }
      }
      opts.log.error("database failed quick_check; moved aside and starting fresh", {
        backup,
        result,
      });
      db = new Database(file, { create: true, strict: true });
    }
  }
  configure(db);
  const { from, to } = migrate(db);
  if (from !== to) opts.log.info("database migrated", { from, to });
  return db;
}
