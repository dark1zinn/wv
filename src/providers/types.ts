/** Provider-facing types (PLAN §6.1). Grows with the providers; only what's implemented lives here. */

/** An account provider: a way of talking to a service (PLAN §6). `spotify-web` and `spotify-api` both reach Spotify. */
export type ProviderId = "local" | "spotify-web" | "spotify-api" | "ytmusic";
/**
 * A service that owns ids: track links, playlists and likes are keyed by service, so Spotify items read through
 * `spotify-web` and through `spotify-api` are the same rows.
 */
export type ServiceId = "local" | "spotify" | "ytmusic";
/** Providers that need a login (everything but `local`). */
export type AccountProviderId = Exclude<ProviderId, "local">;

export const SERVICE_OF: Record<ProviderId, ServiceId> = {
  local: "local",
  "spotify-web": "spotify",
  "spotify-api": "spotify",
  ytmusic: "ytmusic",
};

/** Keyring entry (`Bun.secrets`, service "wv") holding each provider's credentials as JSON (PLAN §6.6, §22). */
export const SECRET_NAME: Record<AccountProviderId, string> = {
  "spotify-web": "spotify-web:cookies",
  "spotify-api": "spotify-api:tokens",
  ytmusic: "ytmusic:cookies",
};

export interface AudioFormat {
  codec?: string;
  bitrateKbps?: number;
  container?: string;
}

/** Something an engine can play. */
export type Playable =
  | { kind: "file"; path: string }
  | {
      kind: "url";
      url: string;
      headers?: Record<string, string>;
      expiresAt?: number;
      format?: AudioFormat;
    }
  | { kind: "connect"; uri: string; deviceId: string };

export interface ProviderArtistRef {
  /** Provider id (YTM: channel id `UC…`), when the provider links the name. */
  id?: string;
  name: string;
}

/** A song/video as one provider describes it. Display strings keep the provider's casing. */
export interface ProviderTrack {
  provider: ServiceId;
  /** YTM: the video id. Spotify: the base-62 track id (not the `spotify:track:` URI). */
  id: string;
  title: string;
  /** Performing artists in credit order; for YTM videos the uploading channel. */
  artists: ProviderArtistRef[];
  album?: {
    id?: string;
    name: string;
    artUrl?: string;
    year?: number;
    trackNo?: number;
    discNo?: number;
  };
  /** Always known and > 0 for tracks a provider returns. */
  durationMs: number;
  isrc?: string;
  explicit?: boolean;
  /** YTM: "song" = topic-channel audio (ATV), "video" = music video or other upload (OMV/UGC). */
  kind?: "song" | "video" | "upload" | "episode";
  /** Largest square-ish thumbnail URL. */
  artUrl?: string;
}

export interface ProviderAlbum {
  provider: ServiceId;
  /** YTM: browse id `MPREb_…`. */
  id: string;
  title: string;
  artists: ProviderArtistRef[];
  year?: number;
  kind?: "album" | "single" | "ep";
  artUrl?: string;
}

export interface ProviderArtist {
  provider: ServiceId;
  /** YTM: channel id `UC…`. */
  id: string;
  name: string;
  artUrl?: string;
}

export interface AlbumDetail extends ProviderAlbum {
  /** In album order; `album` is filled on every track. */
  tracks: ProviderTrack[];
}

export interface ArtistDetail extends ProviderArtist {
  /** The provider's "top songs" for the artist, best first. */
  topTracks: ProviderTrack[];
}

/** Each list in the provider's own relevance order. */
export interface SearchResults {
  tracks: ProviderTrack[];
  albums: ProviderAlbum[];
  artists: ProviderArtist[];
}

export type SearchKind = "track" | "album" | "artist";

/** The logged-in account, as the provider names it. */
export interface AccountInfo {
  id?: string;
  name: string;
  /** Spotify Premium / YouTube Music Premium, when the provider says. */
  premium?: boolean;
}

/** One page of a provider list; `next` is an opaque cursor for the following page, null on the last one. */
export interface Page<T> {
  items: T[];
  next: string | null;
  /** Total item count across pages, when the provider reports it. */
  total?: number;
}

export interface ProviderPlaylist {
  provider: ServiceId;
  /** Spotify: base-62 playlist id. YTM: playlist id (`PL…`, `VL` prefix stripped). */
  id: string;
  name: string;
  description?: string;
  owner?: { id?: string; name: string };
  /** The logged-in account may add/remove items (owned or collaborative). */
  writable: boolean;
  trackCount?: number;
  /** Changes whenever the contents change (Spotify `snapshot_id` / GQL revision). Absent when the provider has none. */
  snapshot?: string;
  artUrl?: string;
}

export interface PlaylistEntry {
  track: ProviderTrack;
  /** Epoch ms the item was added, when the provider says. */
  addedAt?: number;
  /** Provider id of this playlist row (YTM `setVideoId`, Spotify GQL item uid), needed to remove one duplicate. */
  itemId?: string;
}

export interface LikedEntry {
  track: ProviderTrack;
  /** Epoch ms the track was liked, when the provider says (YouTube Music doesn't). */
  likedAt?: number;
}

/** A playlist row to remove: the track's provider id, plus the row id when the provider removes by row. */
export interface PlaylistRemoval {
  id: string;
  /** `PlaylistEntry.itemId` (Spotify GQL uid, YTM setVideoId); without it every row of `id` goes. */
  itemId?: string;
}

/**
 * An account's library (PLAN §6.1 `MetadataProvider`): reads, writes and the track search used to link canonical
 * tracks to this service (PLAN §7.1, §10). Every list is paged; items the provider returns that aren't tracks
 * (podcast episodes, Spotify local files, unavailable videos) are skipped. Methods throw `ProviderError` (kind `auth`
 * when the credentials are dead, `forbidden` when the account may not do it).
 */
export interface AccountProvider {
  readonly id: AccountProviderId;
  readonly service: Exclude<ServiceId, "local">;
  /** Checks the credentials against the service and returns who is logged in. */
  account(): Promise<AccountInfo>;
  /** The playlists in the account's library (owned and followed), in the user's library order. */
  myPlaylists(cursor?: string): Promise<Page<ProviderPlaylist>>;
  /** Metadata of one playlist (for snapshot checks), or null when it's gone or private. */
  playlist(id: string): Promise<ProviderPlaylist | null>;
  /** A playlist's items in playlist order. */
  playlistItems(id: string, cursor?: string): Promise<Page<PlaylistEntry>>;
  /** Liked/saved tracks, most recently liked first. */
  likedTracks(cursor?: string): Promise<Page<LikedEntry>>;

  /** Like (save) or unlike tracks by provider id. Idempotent: liking a liked track is not an error. */
  setLiked(ids: string[], liked: boolean): Promise<void>;
  /** Append tracks (provider ids, in order) to the end of a playlist the account may edit. */
  playlistAdd(playlistId: string, ids: string[]): Promise<void>;
  /** Remove playlist rows. Rows that are already gone are not an error. */
  playlistRemove(playlistId: string, items: PlaylistRemoval[]): Promise<void>;
  /** Create a private playlist in the account's library and return its id; absent when the provider can't. */
  createPlaylist?(name: string, opts?: { description?: string }): Promise<string>;
  /**
   * Track search, best first. Spotify providers also accept `isrc:<ISRC>` as the query. Only songs/tracks: no
   * videos, episodes or uploads.
   */
  searchTracks(q: string, limit: number): Promise<ProviderTrack[]>;
}
