import type { Database } from "bun:sqlite";
import { kvGet, kvSet } from "./kv.ts";
import type { AccountService } from "./playlists.ts";

/**
 * Linked playlist groups, sync issues and the write journal (PLAN §7.3, §7.4, §14). Synchronous; callers own
 * transactions where several statements must hold together.
 */

export type GroupMode = "view" | "mirror" | "push";

export interface GroupRow {
  id: number;
  name: string;
  mode: GroupMode;
  primary: AccountService | null;
  /** Canonical track ids both sides held after the last applied sync; null before the first. */
  base: number[] | null;
  baseAt: number | null;
  confirmedAt: number | null;
  /** Member playlist ids (local `playlists.id`). */
  members: number[];
}

export type IssueKind = "unmatched" | "low_confidence" | "write_failed" | "quota";

export interface IssueRow {
  id: number;
  kind: IssueKind;
  service: AccountService | null;
  trackId: number | null;
  playlistId: number | null;
  detail: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

/** One journaled write. `payload` is JSON the undo step understands. */
export interface JournalEntry {
  id: number;
  runId: string;
  op: JournalOp;
  provider: string;
  target: string;
  payload: unknown;
  at: number;
}

/**
 * `add`/`remove` on a playlist (`target` = its external id), `like`/`unlike` (`target` = "liked"), and `base`: a
 * group's previous merge base (`target` = group id), restored by undo so the next merge doesn't undo the undo.
 */
export type JournalOp = "add" | "remove" | "like" | "unlike" | "base";

interface GroupDbRow {
  id: number;
  name: string;
  mode: GroupMode;
  primary_provider: AccountService | null;
  base_snapshot: string | null;
  base_at: number | null;
  confirmed_at: number | null;
}

function parseBase(raw: string | null): number[] | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => Number.isInteger(x)) ? (v as number[]) : null;
  } catch {
    return null;
  }
}

function toGroup(db: Database, r: GroupDbRow): GroupRow {
  const members = db
    .query<{ id: number }, [number]>(
      "SELECT id FROM playlists WHERE group_id = ? ORDER BY provider, id",
    )
    .all(r.id)
    .map((m) => m.id);
  return {
    id: r.id,
    name: r.name,
    mode: r.mode,
    primary: r.primary_provider,
    base: parseBase(r.base_snapshot),
    baseAt: r.base_at,
    confirmedAt: r.confirmed_at,
    members,
  };
}

const GROUP_COLS = "id, name, mode, primary_provider, base_snapshot, base_at, confirmed_at";

export function createGroup(
  db: Database,
  g: { name: string; mode: GroupMode; primary: AccountService | null; members: number[] },
): GroupRow {
  return db.transaction(() => {
    const row = db
      .query<{ id: number }, [string, string, string | null]>(
        "INSERT INTO playlist_groups (name, mode, primary_provider) VALUES (?, ?, ?) RETURNING id",
      )
      .get(g.name, g.mode, g.primary);
    const id = row!.id;
    const set = db.query("UPDATE playlists SET group_id = ? WHERE id = ?");
    for (const m of g.members) set.run(id, m);
    return getGroup(db, id)!;
  })();
}

export function getGroup(db: Database, id: number): GroupRow | null {
  const r = db
    .query<GroupDbRow, [number]>(`SELECT ${GROUP_COLS} FROM playlist_groups WHERE id = ?`)
    .get(id);
  return r ? toGroup(db, r) : null;
}

export function listGroups(db: Database): GroupRow[] {
  return db
    .query<GroupDbRow, []>(
      `SELECT ${GROUP_COLS} FROM playlist_groups ORDER BY name COLLATE NOCASE, id`,
    )
    .all()
    .map((r) => toGroup(db, r));
}

/** Delete a group; its playlists stay (ungrouped). */
export function deleteGroup(db: Database, id: number): boolean {
  return db.transaction(() => {
    db.query("UPDATE playlists SET group_id = NULL WHERE group_id = ?").run(id);
    return db.query("DELETE FROM playlist_groups WHERE id = ?").run(id).changes > 0;
  })();
}

/** Record the state both sides reached after an applied sync (the next merge's base). */
export function setGroupBase(db: Database, id: number, base: number[], at: number): void {
  db.query("UPDATE playlist_groups SET base_snapshot = ?, base_at = ? WHERE id = ?").run(
    JSON.stringify(base),
    at,
    id,
  );
}

/** Put back a base recorded in the journal (null = before the first sync). */
export function restoreGroupBase(
  db: Database,
  id: number,
  base: number[] | null,
  at: number | null,
): void {
  db.query("UPDATE playlist_groups SET base_snapshot = ?, base_at = ? WHERE id = ?").run(
    base === null ? null : JSON.stringify(base),
    at,
    id,
  );
}

export function confirmGroup(db: Database, id: number, at: number): void {
  db.query("UPDATE playlist_groups SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL").run(
    at,
    id,
  );
}

/** Groups left with fewer than two playlists (a member vanished from its account) are dissolved. */
export function pruneGroups(db: Database): number {
  return db.transaction(() => {
    const lonely = db
      .query<{ id: number }, []>(
        `SELECT g.id FROM playlist_groups g
         WHERE (SELECT count(*) FROM playlists p WHERE p.group_id = g.id) < 2`,
      )
      .all();
    for (const g of lonely) deleteGroup(db, g.id);
    return lonely.length;
  })();
}

// ---- sync issues ----

interface IssueDbRow {
  id: number;
  kind: IssueKind;
  provider: AccountService | null;
  track_id: number | null;
  playlist_id: number | null;
  detail: string | null;
  created_at: number;
  resolved_at: number | null;
}

function toIssue(r: IssueDbRow): IssueRow {
  return {
    id: r.id,
    kind: r.kind,
    service: r.provider,
    trackId: r.track_id,
    playlistId: r.playlist_id,
    detail: r.detail,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

const ISSUE_COLS = "id, kind, provider, track_id, playlist_id, detail, created_at, resolved_at";

/**
 * Record an issue unless the same one is already open, or was resolved as `skip` (the user said to leave that track
 * alone there). Returns the open issue, or null when it was skipped before.
 */
export function raiseIssue(
  db: Database,
  i: {
    kind: IssueKind;
    service: AccountService | null;
    trackId: number | null;
    playlistId: number | null;
    detail: string | null;
  },
  now: number,
): IssueRow | null {
  const same = db
    .query<IssueDbRow, [string, string | null, number | null, number | null]>(
      `SELECT ${ISSUE_COLS} FROM sync_issues WHERE kind = ? AND provider IS ? AND track_id IS ? AND playlist_id IS ?
       ORDER BY resolved_at IS NULL DESC, id DESC LIMIT 1`,
    )
    .get(i.kind, i.service, i.trackId, i.playlistId);
  if (same && same.resolved_at === null) {
    db.query("UPDATE sync_issues SET detail = ? WHERE id = ?").run(i.detail, same.id);
    return toIssue({ ...same, detail: i.detail });
  }
  if (same && same.detail?.startsWith(SKIPPED)) return null;
  const row = db
    .query<
      IssueDbRow,
      [string, string | null, number | null, number | null, string | null, number]
    >(
      `INSERT INTO sync_issues (kind, provider, track_id, playlist_id, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING ${ISSUE_COLS}`,
    )
    .get(i.kind, i.service, i.trackId, i.playlistId, i.detail, now);
  return toIssue(row!);
}

/** Marker prefix of an issue resolved as `skip`; such tracks aren't raised again for the same place. */
const SKIPPED = "skipped: ";

/** Whether the user chose to skip this track for this service (and playlist, when given). */
export function isSkipped(
  db: Database,
  service: AccountService,
  trackId: number,
  playlistId: number | null,
): boolean {
  return (
    (db
      .query<{ n: number }, [string, number, number | null]>(
        `SELECT count(*) AS n FROM sync_issues WHERE provider = ? AND track_id = ? AND playlist_id IS ?
         AND resolved_at IS NOT NULL AND detail LIKE '${SKIPPED}%'`,
      )
      .get(service, trackId, playlistId)?.n ?? 0) > 0
  );
}

export function openIssues(db: Database): IssueRow[] {
  return db
    .query<IssueDbRow, []>(
      `SELECT ${ISSUE_COLS} FROM sync_issues WHERE resolved_at IS NULL ORDER BY id`,
    )
    .all()
    .map(toIssue);
}

export function getIssue(db: Database, id: number): IssueRow | null {
  const r = db
    .query<IssueDbRow, [number]>(`SELECT ${ISSUE_COLS} FROM sync_issues WHERE id = ?`)
    .get(id);
  return r ? toIssue(r) : null;
}

/** Close an issue. `skip` keeps it as a marker so the same issue isn't raised again. */
export function resolveIssue(
  db: Database,
  id: number,
  action: "skip" | "retry" | "link",
  now: number,
): void {
  if (action === "retry") {
    db.query("DELETE FROM sync_issues WHERE id = ?").run(id);
    return;
  }
  const prefix = action === "skip" ? SKIPPED : "linked: ";
  db.query(
    "UPDATE sync_issues SET resolved_at = ?, detail = ? || coalesce(detail, '') WHERE id = ?",
  ).run(now, prefix, id);
}

/** Close the open issues of a track on a service (it got a link, or was written successfully). */
export function closeIssuesFor(
  db: Database,
  service: AccountService,
  trackId: number,
  now: number,
): void {
  db.query(
    `UPDATE sync_issues SET resolved_at = ? WHERE provider = ? AND track_id = ? AND resolved_at IS NULL
     AND kind IN ('unmatched', 'low_confidence')`,
  ).run(now, service, trackId);
}

// ---- journal ----

export function journal(
  db: Database,
  e: { runId: string; op: JournalOp; provider: string; target: string; payload: unknown },
  at: number,
): void {
  db.query(
    "INSERT INTO sync_log (run_id, op, provider, target, payload, at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(e.runId, e.op, e.provider, e.target, JSON.stringify(e.payload), at);
}

interface JournalDbRow {
  id: number;
  run_id: string;
  op: JournalOp;
  provider: string;
  target: string;
  payload: string;
  at: number;
}

const UNDONE_KV = "sync.undone";

/** Runs already undone, newest last (bounded). */
function undoneRuns(db: Database): string[] {
  try {
    const v: unknown = JSON.parse(kvGet(db, UNDONE_KV) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The newest run that hasn't been undone. Undo runs (`undo:` ids) are journaled too but never undone themselves. */
export function lastRun(db: Database): string | null {
  return (
    db
      .query<{ run_id: string }, [string]>(
        `SELECT run_id FROM sync_log WHERE run_id NOT LIKE 'undo:%'
           AND run_id NOT IN (SELECT value FROM json_each(?))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(JSON.stringify(undoneRuns(db)))?.run_id ?? null
  );
}

export function runEntries(db: Database, runId: string): JournalEntry[] {
  return db
    .query<JournalDbRow, [string]>(
      "SELECT id, run_id, op, provider, target, payload, at FROM sync_log WHERE run_id = ? ORDER BY id",
    )
    .all(runId)
    .map((r) => ({
      id: r.id,
      runId: r.run_id,
      op: r.op,
      provider: r.provider,
      target: r.target,
      payload: JSON.parse(r.payload) as unknown,
      at: r.at,
    }));
}

/** Remember a run as undone, so the next undo reverts the run before it. */
export function markUndone(db: Database, runId: string): void {
  const list = undoneRuns(db);
  if (!list.includes(runId)) list.push(runId);
  kvSet(db, UNDONE_KV, JSON.stringify(list.slice(-100)));
}
