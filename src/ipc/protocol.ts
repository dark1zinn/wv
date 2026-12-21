import type {
  AccountProviderName,
  AccountServiceName,
  HitKind,
  LoginMethod,
  Method,
  SearchSource,
  Topic,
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
export type TrackSource = "local" | "ytmusic";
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
  "library.tracks": { items: LikedItemView[]; total: number };
  "providers.list": { providers: ProviderView[] };
  "providers.login.begin": LoginView;
  "providers.login.poll": LoginView;
  "providers.login.complete": LoginView;
  "providers.login.cancel": LoginView;
  "providers.logout": ProviderView;
  "playlists.list": { playlists: PlaylistView[] };
  "playlists.get": { playlist: PlaylistView; items: PlaylistItemView[]; total: number };
  "playlists.sync": SyncResultView;
}

export type Result<M extends Method> = Results[M];

export interface Notifications {
  "player.state": PlayerSnapshot;
  "player.position": { positionMs: number; durationMs: number | null; sampledAt: number };
  "track.changed": { track: TrackInfo | null; index: number };
  "queue.changed": { length: number; index: number };
  "library.changed":
    | { kind: "scan"; added: number; updated: number; removed: number }
    | { kind: "sync"; services: AccountServiceName[] };
  toast: { level: "info" | "warn" | "error"; text: string };
  "auth.changed": ProviderView;
  "sync.progress": {
    service: AccountServiceName;
    phase: "playlists" | "items" | "likes" | "done" | "failed";
    done: number;
    total: number | null;
    message?: string;
  };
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
] as const;
