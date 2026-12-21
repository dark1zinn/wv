/** Provider-facing types (PLAN §6.1). Grows with the providers; only what's implemented lives here. */

export type ProviderId = "local" | "spotify-web" | "spotify-api" | "ytmusic";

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
  provider: ProviderId;
  /** YTM: the video id. */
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
  provider: ProviderId;
  /** YTM: browse id `MPREb_…`. */
  id: string;
  title: string;
  artists: ProviderArtistRef[];
  year?: number;
  kind?: "album" | "single" | "ep";
  artUrl?: string;
}

export interface ProviderArtist {
  provider: ProviderId;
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
