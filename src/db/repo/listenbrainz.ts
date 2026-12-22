import type { Database } from "bun:sqlite";

/** The ListenBrainz retry queue: listens as submit-listens JSON, oldest first. */

export interface QueuedListen {
  id: number;
  listen: string;
}

/** Append a listen, then drop the oldest beyond `max` so an endless outage can't grow the table without bound. */
export function enqueueListen(db: Database, listenedAt: number, listen: string, max: number): void {
  db.transaction(() => {
    db.query("INSERT INTO listenbrainz_queue(listened_at, listen) VALUES (?, ?)").run(
      listenedAt,
      listen,
    );
    db.query(
      `DELETE FROM listenbrainz_queue WHERE id NOT IN
         (SELECT id FROM listenbrainz_queue ORDER BY listened_at DESC, id DESC LIMIT ?)`,
    ).run(max);
  })();
}

export function queuedListens(db: Database, limit: number): QueuedListen[] {
  return db
    .query<QueuedListen, [number]>(
      "SELECT id, listen FROM listenbrainz_queue ORDER BY listened_at, id LIMIT ?",
    )
    .all(limit);
}

export function countQueuedListens(db: Database): number {
  return db.query<{ n: number }, []>("SELECT count(*) AS n FROM listenbrainz_queue").get()?.n ?? 0;
}

export function deleteQueuedListens(db: Database, ids: readonly number[]): void {
  const del = db.query("DELETE FROM listenbrainz_queue WHERE id = ?");
  db.transaction(() => {
    for (const id of ids) del.run(id);
  })();
}
