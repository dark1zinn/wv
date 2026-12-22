-- 0007_listenbrainz.sql: listens ListenBrainz could not take yet (offline, 5xx, rate-limited), sent later in batches.
CREATE TABLE listenbrainz_queue (
  id INTEGER PRIMARY KEY,
  -- Epoch seconds the play started (the listen's listened_at).
  listened_at INTEGER NOT NULL,
  -- The listen as JSON, ready for submit-listens.
  listen TEXT NOT NULL
);
CREATE INDEX listenbrainz_queue_order ON listenbrainz_queue(listened_at, id);
