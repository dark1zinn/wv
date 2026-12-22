-- 0008_indexes: foreign keys the library queries filter on. Without them search's "has a local file" checks and
-- album/artist track lists scan whole tables per candidate (seconds on a 100k-track library).
CREATE INDEX tracks_album ON tracks(album_id);
CREATE INDEX track_artists_artist ON track_artists(artist_id);
CREATE INDEX albums_artist ON albums(album_artist_id);
