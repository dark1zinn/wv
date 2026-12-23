import type {
  AccountProviderName,
  AccountServiceName,
  BrowserName,
  GroupMode,
  HitKind,
  LoginMethod,
  Method,
  SearchSource,
  Topic,
  UiMode,
} from "./schema.ts";

/** JSON-RPC 2.0 envelopes and the typed results/notifications of every method (PLAN §11). */

export type EngineKind = "mpv" | "spotify-connect" | "librespot";

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: unknown;
}

export type RepeatMode = "off" | "one" | "all";
/** Where a track's audio comes from. */
export type TrackSource = "local" | "ytmusic" | "spotify";
export type PlayerStatus = "playing" | "paused" | "stopped";

export interface TrackInfo {
  id: number;
  title: string;
  artists: string[];
  album: string | null;
  year: number | null;
  durationMs: number;
  /** Where the audio comes (or would come) from. */
  source: TrackSource;
  path: string | null;
  /** Playing a lower-confidence (0.55–0.72) YouTube Music match. */
  flagged?: boolean;
  /** Services the track is linked on (the S / Y badges). */
  services: AccountServiceName[];
  /** A local file exists: downloaded by wv or the user's own (the ↓ badge). */
  local: boolean;
  /** Services it's liked on (♥). */
  liked: AccountServiceName[];
  /**
   * Confidence of the YouTube Music video it streams from when that link is a matcher guess (⚠ below 0.72); null for
   * local files, exact, ISRC and manual links, or when no video is linked yet.
   */
  confidence: number | null;
}

/** What the engine is playing: codec and bitrate of the stream or file ("opus 160k"). */
export interface StreamInfoView {
  codec: string | null;
  bitrateKbps: number | null;
}

export interface PlayerSnapshot {
  status: PlayerStatus;
  track: TrackInfo | null;
  positionMs: number;
  durationMs: number | null;
  /** User volume 0–100 (before the perceptual curve). */
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Index of the current item in the queue, -1 when none. */
  index: number;
  queueLength: number;
  engine: EngineKind;
  /** Epoch ms when positionMs was sampled; clients interpolate while playing. */
  sampledAt: number;
  /** The loaded stream or file; null when nothing is loaded. */
  stream: StreamInfoView | null;
}

export interface QueueItemView {
  index: number;
  track: TrackInfo;
}

export interface QueueView {
  index: number;
  items: QueueItemView[];
  canUndo: boolean;
  canRedo: boolean;
  /** `playback.autoplay`: what plays once the queue ends (YouTube Music radio for the last track). */
  autoplay: AutoplayView;
}

export interface AutoplayView {
  enabled: boolean;
  /** Where the suggestions come from, e.g. "YT Music radio"; null when there are none. */
  source: string | null;
  /** Appended to the queue when it ends; `index` counts from 0 within this list. */
  items: QueueItemView[];
}

/** A row of a track list (liked, local files, an album or artist): `likedAt` only for the liked view. */
export interface TrackItemView {
  index: number;
  track: TrackInfo;
  likedAt: number | null;
}

export interface AlbumView {
  id: number;
  title: string;
  artist: string | null;
  year: number | null;
  trackCount: number;
  artUrl: string | null;
}

export interface ArtistView {
  id: number;
  name: string;
  trackCount: number;
}

export interface LyricLineView {
  atMs: number;
  text: string;
}

/**
 * A track's cover art, resized (PLAN §18): `path` is a PNG in the daemon's art cache on this machine (the TUI reads it;
 * the daemon may evict it later, so read it right away). `width`/`height` are its real pixel size, within the
 * requested box. `color` is the art's dominant colour (initials fallback, themes); `palette` tints the TUI's Zen layout
 * (daemons before 0.1.3 don't send it).
 */
export interface ArtView {
  trackId: number;
  path: string;
  width: number;
  height: number;
  color: `#${string}`;
  palette?: CoverPaletteView;
}

/** What a cover gives a colour scheme: the hue and saturation of its average and of its most vivid spot. */
export interface CoverPaletteView {
  /** 0–360. */
  hue: number;
  /** 0–1. */
  sat: number;
  accentHue: number;
  accentSat: number;
}

/** Lyrics of a track (PLAN §21). Synced lines win; `instrumental` means "known: no words". */
export interface LyricsView {
  trackId: number;
  lines: LyricLineView[] | null;
  plain: string | null;
  instrumental: boolean;
  /** LRCLIB (synced or plain), or YouTube Music's plain lyrics of the linked video when LRCLIB has none. */
  source: "lrclib" | "ytmusic" | null;
  /** The user's per-track offset; add it to the playback position before picking the current line. */
  offsetMs: number;
}

export interface MatchFeaturesView {
  title: number;
  artist: number;
  duration: number;
  type: number;
  penalty: number;
}

/** A YouTube Music candidate for a catalog track (fix match dialog, PLAN §17.2). */
export interface MatchCandidateView {
  videoId: string;
  title: string;
  channel: string | null;
  durationMs: number;
  /** Candidate minus track duration. */
  deltaMs: number;
  /** "song", "video · official artist", … */
  kind: string | null;
  score: number;
  features: MatchFeaturesView;
  /** The track's current link. */
  current: boolean;
}

export interface MatchCandidatesView {
  track: TrackInfo;
  current: { videoId: string; method: string; confidence: number; pinned: boolean } | null;
  /** Best first. */
  candidates: MatchCandidateView[];
}

export interface ConfigView {
  /** The effective config (defaults filled in). */
  config: unknown;
  path: string;
}

export interface ConfigSetView {
  key: string;
  value: unknown;
  /** The running daemon can't apply it live; it takes effect after `wv daemon restart`. */
  restart: boolean;
}

/** Track details of a search hit (provider hits aren't in the catalog yet, so they have no id). */
export interface HitTrack {
  title: string;
  artists: string[];
  album: string | null;
  year: number | null;
  durationMs: number;
  source: TrackSource;
}

export interface SearchHitView {
  kind: HitKind;
  source: SearchSource;
  /** Catalog id (local hits). */
  id?: number;
  /** Provider ref (`ytmusic:<kind>:<id>`), for hits not in the catalog. */
  ref?: string;
  label: string;
  score: number;
  track?: HitTrack;
  /** The catalog track of a track hit with an `id` (services, local file, likes). */
  info?: TrackInfo;
}

export interface LibraryStatsView {
  tracks: number;
  albums: number;
  artists: number;
  files: number;
  totalDurationMs: number;
  totalBytes: number;
  root: string;
  scanning: boolean;
}

export interface ScanResultView {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: { path: string; message: string }[];
  durationMs: number;
}

/**
 * Auth state of one account provider (PLAN §6.6 `wv accounts`). `anonymous`: no login, and the provider still works
 * without one (YouTube Music search and streaming).
 */
export type AuthState = "ok" | "expiring" | "anonymous" | "needs-login" | "error" | "disabled";

export interface ProviderView {
  id: AccountProviderName;
  service: AccountServiceName;
  enabled: boolean;
  state: AuthState;
  account: { name: string; id?: string; premium?: boolean } | null;
  /** What the provider is used for right now: metadata (search/lookup), library (likes/playlists), source (audio). */
  roles: ("metadata" | "library" | "source")[];
  /** spotify-api: epoch ms the refresh token dies (6 months after the original authorization). */
  loginExpiresAt?: number;
  /** Human-readable problem or warning (expiring login, last error). */
  message?: string;
  /** Epoch ms of the last successful library pull. */
  syncedAt?: number;
}

export type LoginState = "pending" | "done" | "failed" | "canceled";

export interface LoginView {
  loginId: string;
  provider: AccountProviderName;
  method: LoginMethod;
  state: LoginState;
  /** OAuth: the page to open; browser: the login page shown in the window. */
  url?: string;
  /** Instructions or progress for the user. */
  message?: string;
  /** Shown once per provider (spotify-web terms warning, PLAN §6.3). */
  warning?: string;
  account?: { name: string; id?: string; premium?: boolean };
  error?: string;
  /** Import: the browser the login is read from. */
  browser?: BrowserName;
  /** Import from a browser wv picked itself: others to offer when that one has no login, most recently used first. */
  otherBrowsers?: BrowserName[];
}

export interface PlaylistView {
  id: number;
  service: AccountServiceName;
  externalId: string;
  name: string;
  owner: string | null;
  writable: boolean;
  trackCount: number | null;
  itemCount: number;
  syncedAt: number | null;
  /** Open sync issues about this playlist. */
  issues: number;
}

export interface PlaylistItemView {
  index: number;
  track: TrackInfo;
  addedAt: number | null;
}

export interface LikedItemView {
  index: number;
  track: TrackInfo;
  likedAt: number;
  services: AccountServiceName[];
}

/** A linked playlist group (PLAN §7.3). */
export interface GroupView {
  id: number;
  name: string;
  mode: GroupMode;
  /** Service whose order wins (mirror) or that is copied (push). */
  primary: AccountServiceName | null;
  members: PlaylistView[];
  /** The user approved the first mirror/push run; until then scheduled syncs leave the group alone. */
  confirmed: boolean;
  /** Epoch ms of the last applied sync, null before the first. */
  baseAt: number | null;
  /** Distinct tracks across the members. */
  trackCount: number;
}

export type UnresolvedReason = "unmatched" | "low_confidence";

export interface PlanSideView {
  service: AccountServiceName;
  playlistId: number;
  playlistName: string;
  add: TrackInfo[];
  remove: TrackInfo[];
  /** Tracks the plan would add but that have no confident match on this service (they become sync issues). */
  unresolved: { track: TrackInfo; reason: UnresolvedReason; score?: number }[];
}

export interface GroupPlanView {
  groupId: number;
  name: string;
  mode: GroupMode;
  sides: PlanSideView[];
  /** Nothing to write. */
  empty: boolean;
}

export interface GroupSyncView {
  groupId: number;
  name: string;
  plan: GroupPlanView | null;
  /** The plan was written to the providers. */
  applied: boolean;
  /** Why the group wasn't synced: `view` groups never write; `unconfirmed` waits for approval; `not-pulled` lacks data. */
  skipped?: "view" | "unconfirmed" | "not-pulled" | "logged-out";
  error?: string;
}

export interface IssueView {
  id: number;
  kind: "unmatched" | "low_confidence" | "write_failed" | "quota";
  service: AccountServiceName | null;
  track: TrackInfo | null;
  playlist: { id: number; name: string } | null;
  detail: string | null;
  createdAt: number;
}

export interface LikeResultView {
  trackIds: number[];
  on: boolean;
  services: {
    service: AccountServiceName;
    ok: boolean;
    applied: number;
    /** Tracks without a confident match on the service (recorded as sync issues). */
    unresolved: number;
    error?: string;
  }[];
}

export interface UndoView {
  /** The run that was reverted, null when there was nothing to undo. */
  runId: string | null;
  reverted: number;
  failed: { op: string; error: string }[];
  /** Groups whose run was reverted: they don't sync on their own until the user confirms their next plan. */
  paused: string[];
}

export interface SyncServiceResult {
  service: AccountServiceName;
  provider: AccountProviderName;
  ok: boolean;
  playlists: number;
  /** Playlists whose items were (re)fetched this run. */
  playlistsFetched: number;
  likes: number;
  error?: string;
}

export interface SyncResultView {
  services: SyncServiceResult[];
  groups: GroupSyncView[];
  /** Run id in the journal when anything was written (`wv sync undo` reverts it). */
  runId: string | null;
  durationMs: number;
}

export interface HelloResult {
  daemonVersion: string;
  protocol: number;
  pid: number;
  capabilities: string[];
  /** Set when the client speaks a newer protocol: the daemon is exiting so the client can start the new one. */
  restarting?: boolean;
}

export type DownloadStatus = "queued" | "running" | "done" | "failed" | "canceled";
export type DownloadFormat = "opus" | "m4a" | "mp3";

/** One download job (PLAN §9.4). */
export interface DownloadView {
  id: number;
  trackId: number;
  track: TrackInfo | null;
  status: DownloadStatus;
  format: DownloadFormat;
  /** 0..1 */
  progress: number;
  /** Live while running; null otherwise. */
  speedBps: number | null;
  etaS: number | null;
  attempts: number;
  error: string | null;
  /** The library file, once done. */
  path: string | null;
  /** A queued job waits until then (epoch ms) after a throttle or a failed attempt. */
  nextAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DownloadEnqueueView {
  /** New jobs, in queue order. */
  ids: number[];
  skipped: {
    /** The track already has a local file (downloaded or the user's own). */
    downloaded: number;
    /** A queued or running job exists for the track. */
    active: number;
  };
}

export interface DownloadListView {
  jobs: DownloadView[];
  /** Every job in the table by status (not only the listed ones). */
  counts: Record<DownloadStatus, number>;
}

/** Whether the internet can be reached (PLAN §23). Offline, only local files play. */
export interface NetworkView {
  online: boolean;
  /** Set while songs from YouTube keep failing to load although the internet works. */
  youtubeFailing?: true;
}

/** Spotify as a source (PLAN §6.4). */
export interface SpotifySourceView {
  /** `sources.spotify.enabled`. */
  enabled: boolean;
  engine: "spotify-connect" | "librespot";
  /** Why Spotify can't play right now ("log in with …", "no device online", …); null when it can, or is off. */
  problem: string | null;
  devices: {
    name: string;
    type: string;
    active: boolean;
    /** Refuses remote control. */
    restricted: boolean;
    /** The one wv would play on. */
    selected: boolean;
  }[];
}

/** Discord Rich Presence (PLAN §19). */
export interface DiscordView {
  enabled: boolean;
  private: boolean;
  /** `searching`: on, but Discord isn't running (or doesn't answer); it is picked up when it starts. */
  state: "off" | "private" | "searching" | "connected";
  /** What Discord shows now, null when nothing (paused, blocked, private, not connected). */
  activity: { details: string; state: string } | null;
}

export interface Results {
  "system.hello": HelloResult;
  "system.shutdown": { ok: true };
  "events.subscribe": { topics: Topic[] };
  "player.state": PlayerSnapshot;
  "player.play": PlayerSnapshot;
  "player.pause": PlayerSnapshot;
  "player.toggle": PlayerSnapshot;
  "player.stop": PlayerSnapshot;
  "player.next": PlayerSnapshot;
  "player.prev": PlayerSnapshot;
  "player.seek": PlayerSnapshot;
  "player.volume": PlayerSnapshot;
  "player.mute": PlayerSnapshot;
  "player.shuffle": PlayerSnapshot;
  "player.repeat": PlayerSnapshot;
  "queue.list": QueueView;
  "queue.add": QueueView;
  "queue.remove": QueueView;
  "queue.move": QueueView;
  "queue.clear": QueueView;
  "queue.undo": QueueView;
  "queue.redo": QueueView;
  "library.search": { hits: SearchHitView[] };
  "library.scan": ScanResultView;
  "library.stats": LibraryStatsView;
  "library.tracks": { items: TrackItemView[]; total: number };
  "library.albums": { items: AlbumView[]; total: number };
  "library.artists": { items: ArtistView[]; total: number };
  /** Null when the track has no art anywhere. */
  "art.get": ArtView | null;
  "lyrics.get": LyricsView;
  "lyrics.offset": LyricsView;
  "match.candidates": MatchCandidatesView;
  "match.preview": { ok: true };
  "config.get": ConfigView;
  "config.set": ConfigSetView;
  "ui.get": { values: Record<string, unknown> };
  "ui.set": { ok: true };
  /** `open`: a TUI was there to switch. */
  "ui.mode": { open: boolean };
  "network.status": NetworkView;
  "spotify.devices": SpotifySourceView;
  "librespot.event": { ok: true };
  "discord.status": DiscordView;
  "discord.set": DiscordView;
  "providers.list": { providers: ProviderView[] };
  "providers.login.begin": LoginView;
  "providers.login.poll": LoginView;
  "providers.login.complete": LoginView;
  "providers.login.cancel": LoginView;
  "providers.logout": ProviderView;
  "playlists.list": { playlists: PlaylistView[]; groups: GroupView[] };
  /** `playlist` is null for a linked group (`groupId`): its items are the members' deduped union. */
  "playlists.get": { playlist: PlaylistView | null; items: PlaylistItemView[]; total: number };
  "playlists.sync": SyncResultView;
  "playlists.link": { group: GroupView; plan: GroupPlanView | null };
  "playlists.unlink": { ok: true };
  "playlists.suggest": { pairs: { a: PlaylistView; b: PlaylistView }[] };
  "playlists.create": PlaylistView;
  "library.like": LikeResultView;
  "sync.issues": { issues: IssueView[] };
  "sync.resolve": IssueView;
  "sync.undo": UndoView;
  "match.pin": { trackId: number };
  "match.merge": { trackId: number };
  "match.split": { trackId: number };
  "downloads.enqueue": DownloadEnqueueView;
  "downloads.list": DownloadListView;
  "downloads.cancel": { changed: number };
  "downloads.retry": { changed: number };
}

export type Result<M extends Method> = Results[M];

export interface Notifications {
  "player.state": PlayerSnapshot;
  "player.position": { positionMs: number; durationMs: number | null; sampledAt: number };
  "track.changed": { track: TrackInfo | null; index: number };
  "queue.changed": { length: number; index: number };
  "library.changed":
    | { kind: "scan"; added: number; updated: number; removed: number }
    | { kind: "sync"; services: AccountServiceName[] }
    | { kind: "download"; ids: number[] };
  toast: { level: "info" | "warn" | "error"; text: string };
  "auth.changed": ProviderView;
  "sync.progress": {
    service: AccountServiceName;
    phase: "playlists" | "items" | "likes" | "groups" | "done" | "failed";
    done: number;
    total: number | null;
    message?: string;
  };
  /** A job changed (status, progress); `track` is omitted to keep progress events small. */
  "download.progress": Omit<DownloadView, "track">;
  /** A config key was set (by `wv config set`, the TUI's Settings view, or another client). */
  "config.changed": { key: string; value: unknown };
  "discord.changed": DiscordView;
  "network.changed": NetworkView;
  /** `wv ui zen|classic`: open TUIs switch their layout. */
  "ui.mode": { mode: UiMode };
}

export const CAPABILITIES = [
  "player",
  "queue",
  "library.local",
  "events",
  "search.ytmusic",
  "source.ytmusic",
  "accounts",
  "playlists",
  "downloads",
  "lyrics",
  "config",
  "discord",
  "source.spotify",
] as const;
