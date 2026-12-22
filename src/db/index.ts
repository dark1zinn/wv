import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "../core/log.ts";
import m0001 from "./migrations/0001_init.sql" with { type: "text" };
import m0002 from "./migrations/0002_accounts.sql" with { type: "text" };
import m0003 from "./migrations/0003_playlist_seen_by.sql" with { type: "text" };
import m0004 from "./migrations/0004_sync.sql" with { type: "text" };
import m0005 from "./migrations/0005_downloads.sql" with { type: "text" };
import m0006 from "./migrations/0006_tui.sql" with { type: "text" };
import m0007 from "./migrations/0007_listenbrainz.sql" with { type: "text" };
import m0008 from "./migrations/0008_indexes.sql" with { type: "text" };

/** Ordered migrations; index + 1 is the `user_version` each one produces. Append only. */
export const MIGRATIONS: readonly string[] = [
  m0001,
  m0002,
  m0003,
  m0004,
  m0005,
  m0006,
  m0007,
  m0008,
];
export const SCHEMA_VERSION = MIGRATIONS.length;

const PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA foreign_keys = ON",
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
  /**
   * Run `PRAGMA quick_check` and move a corrupt file aside (PLAN §23). Only the daemon's startup connection may
   * set this: renaming the files under another open connection would split writers across two databases.
   */
  check?: boolean;
  readonly?: boolean;
  /** How long to wait for another connection's lock. Default 5000 ms. */
  busyTimeoutMs?: number;
}

/** Error codes that mean the file itself is damaged, as opposed to busy/locked/IO trouble. */
const CORRUPT_CODES: Record<string, true> = { SQLITE_CORRUPT: true, SQLITE_NOTADB: true };

/** Returns why the database is corrupt, or null when it's fine. Other errors (busy, IO) propagate. */
function corruption(db: Database): string | null {
  try {
    const rows = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
    const result = rows.map((r) => r.quick_check).join("; ");
    return result === "ok" ? null : result;
  } catch (e) {
    if (e instanceof SQLiteError && CORRUPT_CODES[e.code ?? ""]) return e.message;
    throw e;
  }
}

function configure(db: Database) {
  for (const p of PRAGMAS) db.run(p);
}

export function openDb(file: string, opts: OpenDbOptions): Database {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const busy = `PRAGMA busy_timeout = ${Math.trunc(opts.busyTimeoutMs ?? 5000)}`;
  if (opts.readonly) {
    const db = new Database(file, { readonly: true });
    db.run(busy);
    return db;
  }
  let db = new Database(file, { create: true, strict: true });
  // Before anything else touches the file, so a checkpoint in another connection waits instead of failing.
  db.run(busy);
  if (opts.check && file !== ":memory:") {
    const result = corruption(db);
    if (result !== null) {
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
      db.run(busy);
    }
  }
  configure(db);
  const { from, to } = migrate(db);
  if (from !== to) opts.log.info("database migrated", { from, to });
  return db;
}
