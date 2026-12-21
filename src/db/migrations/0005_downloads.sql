-- 0005_downloads.sql: durable download jobs (PLAN §9.4, §12, M5).
-- The container the job produces (library.format or the one asked for).
ALTER TABLE downloads ADD COLUMN format TEXT NOT NULL DEFAULT 'opus';
-- The YouTube Music video being downloaded (set when the job starts).
ALTER TABLE downloads ADD COLUMN video_id TEXT;
-- The library file, once done.
ALTER TABLE downloads ADD COLUMN path TEXT;
-- A queued job doesn't start before this (epoch ms): backoff after a throttle or a failed attempt.
ALTER TABLE downloads ADD COLUMN next_at INTEGER;
-- yt-dlp's pid (and process group) while running, so a restarted daemon can stop one a crash left behind.
ALTER TABLE downloads ADD COLUMN pid INTEGER;
-- One live job per track.
CREATE UNIQUE INDEX downloads_active ON downloads(track_id) WHERE status IN ('queued', 'running');
CREATE INDEX downloads_status ON downloads(status, next_at, id);
