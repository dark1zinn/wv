-- 0004_sync.sql: merge and sync (PLAN §7.3, §7.4, M4).
-- The provider's own track id of each playlist row, needed to remove rows and to tell which service item is there.
ALTER TABLE playlist_items ADD COLUMN external_id TEXT;
-- When wv first saw each row; the merge's added-at for providers without one (YouTube Music).
ALTER TABLE playlist_items ADD COLUMN seen_at INTEGER;
-- Set when `wv sync undo` reverted the run the entry belongs to.
ALTER TABLE sync_log ADD COLUMN undone_at INTEGER;
-- Groups the user confirmed (the first mirror run is reviewed, PLAN §7.3); NULL until then.
ALTER TABLE playlist_groups ADD COLUMN confirmed_at INTEGER;
CREATE INDEX playlists_group ON playlists(group_id) WHERE group_id IS NOT NULL;
CREATE INDEX sync_issues_open ON sync_issues(resolved_at, playlist_id);
CREATE INDEX sync_log_run ON sync_log(run_id);
-- Rows pulled before external_id existed lack it: refetch every playlist on the next pull.
UPDATE playlists SET synced_at = NULL;
