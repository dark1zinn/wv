-- 0002_accounts.sql: provider libraries pulled from logged-in accounts (PLAN §7, M3).
-- playlists.provider / likes.provider / track_links.provider hold service ids: 'local' | 'spotify' | 'ytmusic'.
ALTER TABLE playlists ADD COLUMN description TEXT;
ALTER TABLE playlists ADD COLUMN track_count INTEGER;
-- Position in the account's own library list, so wv shows playlists in the user's order.
ALTER TABLE playlists ADD COLUMN lib_pos INTEGER;
CREATE INDEX playlists_provider ON playlists(provider, lib_pos);
CREATE INDEX playlist_items_track ON playlist_items(track_id);
CREATE INDEX likes_provider ON likes(provider, liked_at DESC);
