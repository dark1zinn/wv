-- 0003_playlist_seen_by.sql: which account provider last listed a playlist (PLAN §7, M3).
-- spotify-web and spotify-api see different subsets of the same Spotify library (the Web API hides Spotify-owned
-- playlists from development-mode apps), so a provider only prunes the playlists it can see itself.
ALTER TABLE playlists ADD COLUMN seen_by TEXT;
