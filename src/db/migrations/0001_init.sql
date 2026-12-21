-- 0001_init: canonical library, provider links, playback state, sync bookkeeping (PLAN §14).
CREATE TABLE artists (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sort_name TEXT,
  norm TEXT NOT NULL
);
CREATE INDEX artists_norm ON artists(norm);

CREATE TABLE albums (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  norm TEXT NOT NULL,
  year INTEGER,
  album_artist_id INTEGER REFERENCES artists(id),
  art_url TEXT,
  art_path TEXT,
  kind TEXT
);
CREATE INDEX albums_norm ON albums(norm);

CREATE TABLE tracks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  norm TEXT NOT NULL,
  album_id INTEGER REFERENCES albums(id),
  track_no INTEGER,
  disc_no INTEGER,
  duration_ms INTEGER NOT NULL,
  isrc TEXT,
  explicit INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tracks_isrc ON tracks(isrc) WHERE isrc IS NOT NULL;

CREATE TABLE track_artists (
  track_id INTEGER REFERENCES tracks(id) ON DELETE CASCADE,
  artist_id INTEGER REFERENCES artists(id),
  position INTEGER NOT NULL,
  PRIMARY KEY (track_id, position)
);

CREATE TABLE track_links (
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind TEXT,
  method TEXT NOT NULL CHECK (method IN ('exact', 'isrc', 'matcher', 'manual')),
  confidence REAL NOT NULL,
  pinned INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, external_id)
);
CREATE INDEX track_links_track ON track_links(track_id);

CREATE TABLE match_candidates (
  track_id INTEGER,
  provider TEXT,
  external_id TEXT,
  score REAL,
  features TEXT, -- JSON
  rank INTEGER,
  created_at INTEGER,
  PRIMARY KEY (track_id, provider, external_id)
);

CREATE TABLE local_files (
  id INTEGER PRIMARY KEY,
  track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
  path TEXT UNIQUE NOT NULL,
  format TEXT,
  bitrate INTEGER,
  size INTEGER,
  mtime INTEGER,
  quick_hash TEXT,
  owned INTEGER NOT NULL DEFAULT 0,
  rg_track_gain REAL
);
CREATE INDEX local_files_track ON local_files(track_id);
CREATE INDEX local_files_hash ON local_files(quick_hash);

CREATE TABLE stream_cache (
  provider TEXT,
  external_id TEXT,
  format TEXT,
  url TEXT NOT NULL,
  headers TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, external_id, format)
);

CREATE TABLE likes (
  track_id INTEGER REFERENCES tracks(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  liked_at INTEGER NOT NULL,
  PRIMARY KEY (track_id, provider)
);

CREATE TABLE playlist_groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('view', 'mirror', 'push')),
  primary_provider TEXT,
  base_snapshot TEXT, -- JSON array of track ids
  base_at INTEGER
);

CREATE TABLE playlists (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  external_id TEXT,
  name TEXT NOT NULL,
  owner TEXT,
  writable INTEGER,
  snapshot TEXT,
  art_url TEXT,
  group_id INTEGER REFERENCES playlist_groups(id) ON DELETE SET NULL,
  synced_at INTEGER,
  UNIQUE (provider, external_id)
);

CREATE TABLE playlist_items (
  playlist_id INTEGER REFERENCES playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  track_id INTEGER REFERENCES tracks(id),
  provider_item_id TEXT,
  added_at INTEGER,
  PRIMARY KEY (playlist_id, position)
);

CREATE TABLE plays (
  id INTEGER PRIMARY KEY,
  track_id INTEGER,
  started_at INTEGER,
  ms_played INTEGER,
  source TEXT,
  engine TEXT,
  completed INTEGER,
  scrobbled INTEGER DEFAULT 0
);

CREATE TABLE queue (
  position INTEGER PRIMARY KEY,
  track_id INTEGER NOT NULL,
  origin TEXT -- JSON context
);

CREATE TABLE downloads (
  id INTEGER PRIMARY KEY,
  track_id INTEGER,
  status TEXT CHECK (status IN ('queued', 'running', 'done', 'failed', 'canceled')),
  attempts INTEGER DEFAULT 0,
  progress REAL DEFAULT 0,
  error TEXT,
  created_at INTEGER,
  updated_at INTEGER
);

CREATE TABLE lyrics (
  track_id INTEGER PRIMARY KEY,
  synced TEXT,
  plain TEXT,
  source TEXT,
  offset_ms INTEGER DEFAULT 0,
  fetched_at INTEGER
);

CREATE TABLE sync_issues (
  id INTEGER PRIMARY KEY,
  kind TEXT,
  provider TEXT,
  track_id INTEGER,
  playlist_id INTEGER,
  detail TEXT,
  created_at INTEGER,
  resolved_at INTEGER
);

CREATE TABLE sync_log (
  id INTEGER PRIMARY KEY,
  run_id TEXT,
  op TEXT,
  provider TEXT,
  target TEXT,
  payload TEXT,
  at INTEGER
);

-- UI state, volume, last view, etc. Never written back into config.toml.
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Contentless FTS index; rowid = tracks.id, maintained by repo code in the same transaction.
-- contentless_delete lets repo code delete/replace rows without keeping the original text.
CREATE VIRTUAL TABLE tracks_fts USING fts5(
  title, artists, album,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);
