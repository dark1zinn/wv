import type { Database } from "bun:sqlite";

/** The `kv` table: small daemon state (UI state, volume, sync markers). Values are strings; callers encode. */

export function kvGet(db: Database, key: string): string | null {
  return (
    db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key)?.value ??
    null
  );
}

export function kvSet(db: Database, key: string, value: string): void {
  db.query(
    "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function kvDelete(db: Database, key: string): void {
  db.query("DELETE FROM kv WHERE key = ?").run(key);
}

/** Every key starting with `prefix`, for wiping a provider's markers on logout. */
export function kvDeletePrefix(db: Database, prefix: string): void {
  db.query("DELETE FROM kv WHERE substr(key, 1, length(?1)) = ?1").run(prefix);
}
