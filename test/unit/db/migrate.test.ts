import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import {
  migrate,
  openDb,
  SCHEMA_VERSION,
  SchemaTooNewError,
  userVersion,
} from "../../../src/db/index.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "wv-db-"));

test("openDb creates the schema, WAL mode and foreign keys", () => {
  const file = join(tmp(), "nested", "wv.db");
  const db = openDb(file, { log: nullLogger });
  expect(userVersion(db)).toBe(SCHEMA_VERSION);
  expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe(
    "wal",
  );
  expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  // Reopening is a no-op migration.
  db.close();
  expect(userVersion(openDb(file, { log: nullLogger }))).toBe(SCHEMA_VERSION);
});

test("contentless FTS supports search, delete and diacritic folding", () => {
  const db = openDb(":memory:", { log: nullLogger });
  db.run(
    "INSERT INTO tracks_fts(rowid, title, artists, album) VALUES (7, 'Ingrávido', 'Café Tacvba', 'Re')",
  );
  const hit = db
    .query<{ rowid: number }, []>(
      "SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'cafe ingravido'",
    )
    .all();
  expect(hit).toEqual([{ rowid: 7 }]);
  db.run("DELETE FROM tracks_fts WHERE rowid = 7");
  expect(db.query("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'cafe'").all()).toEqual([]);
});

test("cascades provider links when a canonical track is deleted", () => {
  const db = openDb(":memory:", { log: nullLogger });
  db.run(
    "INSERT INTO tracks(id, title, norm, duration_ms, created_at, updated_at) VALUES (1, 'a', 'a', 1, 0, 0)",
  );
  db.run(
    "INSERT INTO track_links(track_id, provider, external_id, method, confidence, updated_at) VALUES (1, 'ytmusic', 'x', 'exact', 1, 0)",
  );
  db.run("DELETE FROM tracks WHERE id = 1");
  expect(db.query("SELECT * FROM track_links").all()).toEqual([]);
});

test("a busy database is never mistaken for a corrupt one", () => {
  const dir = tmp();
  const file = join(dir, "wv.db");
  openDb(file, { log: nullLogger }).close();
  // An exclusive-mode WAL writer locks every other connection out until it closes.
  const holder = new Database(file);
  holder.run("PRAGMA locking_mode = EXCLUSIVE");
  holder.run("BEGIN EXCLUSIVE");
  holder.run("INSERT INTO kv(key, value) VALUES ('k', 'v')");
  try {
    expect(() => openDb(file, { log: nullLogger, check: true, busyTimeoutMs: 20 })).toThrow(
      /locked|busy/i,
    );
    expect(readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(false);
  } finally {
    holder.run("COMMIT");
    holder.close();
  }
  expect(userVersion(openDb(file, { log: nullLogger, check: true }))).toBe(SCHEMA_VERSION);
});

test("refuses a database from a newer wv", () => {
  const db = new Database(":memory:");
  db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  expect(() => migrate(db)).toThrow(SchemaTooNewError);
});

test("moves a corrupt database aside and starts fresh", () => {
  const dir = tmp();
  const file = join(dir, "wv.db");
  writeFileSync(file, "this is not a sqlite database".repeat(200));
  const db = openDb(file, { log: nullLogger, check: true });
  expect(userVersion(db)).toBe(SCHEMA_VERSION);
  expect(readdirSync(dir).some((f) => f.startsWith("wv.db.corrupt-"))).toBe(true);
  expect(existsSync(file)).toBe(true);
});
