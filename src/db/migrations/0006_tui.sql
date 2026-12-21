-- 0006_tui.sql: what the TUI shows about streams and match candidates (M6).
-- Codec and bitrate of a cached stream URL (JSON AudioFormat), so a cached play still shows "opus 160k".
ALTER TABLE stream_cache ADD COLUMN audio TEXT;
-- The candidate video as the matcher saw it, for the fix-match dialog without asking YouTube Music again.
ALTER TABLE match_candidates ADD COLUMN title TEXT;
ALTER TABLE match_candidates ADD COLUMN channel TEXT;
ALTER TABLE match_candidates ADD COLUMN duration_ms INTEGER;
ALTER TABLE match_candidates ADD COLUMN kind TEXT;
