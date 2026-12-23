import type { ExitCode } from "../../cli/exit.ts";
import type { Config } from "../../core/config/schema.ts";
import type { RpcClient } from "../../ipc/client.ts";
import type {
  DiscordView,
  DownloadListView,
  DownloadStatus,
  GroupView,
  IssueView,
  LyricsView,
  NetworkView,
  Notifications,
  PlayerSnapshot,
  PlaylistView,
  ProviderView,
  QueueView,
  Result,
  SpotifySourceView,
  TrackInfo,
  TrackSource,
} from "../../ipc/protocol.ts";
import type { AccountServiceName, Method, Params, Topic } from "../../ipc/schema.ts";
import {
  type ActionId,
  type EngineState,
  type Key,
  KeymapEngine,
  type KeymapName,
  type KeymapOverrides,
  type Mode,
  type SetTimer,
} from "../keymap/index.ts";
import { ArtManager } from "../images/art.ts";
import type { ImageCaps } from "../images/types.ts";
import { type Geometry, geometry } from "../layout.ts";
import { openAccount, providerName } from "../views/accounts.ts";
import { fuzzyHas } from "../text.ts";
import { GLYPHS, type Glyphs } from "../theme/glyphs.ts";
import type { Theme } from "../theme/themes.ts";
import { viewDef } from "../views/registry.ts";
import {
  type Dialog,
  type Row,
  type SelectableRow,
  type TrackRow,
  type ViewCtx,
  type ViewDef,
  type ViewRef,
  viewKey,
} from "../views/types.ts";
import { runAction } from "./actions.ts";
import { type Cursor, follow, newCursor, selection, snap } from "./cursor.ts";
import { handleKey } from "./input.ts";
import { PagedList } from "./paged.ts";
import { opensOnStage, toggleZen, Zen } from "./zen.ts";

/**
 * The TUI store: a mirror of the daemon (kept fresh by notifications) plus all UI state. Plain mutable state with a
 * change signal: the screen repaints on `subscribe` callbacks, coalesced per microtask. `invalidate()` marks data
 * changes so views' rows are rebuilt; position updates only repaint. Key handlers never await: daemon calls go out
 * through `call()` with optimistic updates and reconcile on the reply or notification.
 */

export type Focus = "side" | "main" | "right";
export type ToastLevel = "info" | "warn" | "error";

export interface Toast {
  id: number;
  level: ToastLevel;
  text: string;
  at: number;
  /** What Enter does while the toast shows (PLAN §23 "one-key action"); such toasts stay until used or Esc. */
  action?: (s: Store) => void;
  /** Names the toast so the store can take it back (`login:<provider>` once that login works again). */
  tag?: string;
}

export interface Message {
  at: number;
  level: ToastLevel;
  text: string;
}

/** Overlays the shell draws (dialogs come from views or the shell, see Dialog). */
export type Overlay =
  | { kind: "palette"; query: string; sel: number }
  | { kind: "help"; query: string; scroll: number; typing: boolean }
  | { kind: "dialog"; dialog: Dialog };

/** Toasts: info/warn live this long; errors stay until dismissed (DemoSpec §4.4). */
export const TOAST_MS = 4000;
export const MAX_TOASTS = 3;
/** The messages log keeps this many entries (the demo's was unbounded, §12.14). */
export const MAX_MESSAGES = 500;
export const MAX_RECENT_SEARCHES = 10;

export interface StoreDeps {
  client: Pick<RpcClient, "call" | "subscribe">;
  config: Config;
  theme: Theme;
  /** Resolve a configured theme name (`auto`, a built-in or a custom file) when `ui.theme` changes. */
  loadTheme(name: string): Promise<Theme>;
  /** The user's keymap override file for `name` (problems become warning toasts). */
  loadOverrides(name: KeymapName): Promise<{ overrides?: KeymapOverrides; problems: string[] }>;
  /** Leave the TUI: restore the terminal, print `message`, exit with `code`. */
  exit(code: ExitCode, message: string): void;
  /** Force a full terminal repaint (Ctrl-L). */
  redraw?(): void;
  width: number;
  height: number;
  now?: () => number;
  setTimer?: SetTimer;
  /** Warnings to toast once the UI is up. */
  warnings?: string[];
  /** Keymap overrides already loaded for `config.ui.keymap`. */
  overrides?: KeymapOverrides;
  /** Copy text to the system clipboard (OSC 52); false when the terminal can't. */
  copy?(text: string): boolean;
  /** The client's environment (logins open the browser on this display). */
  env?: Record<string, string | undefined>;
  /** Where custom theme files live (Settings lists them). */
  themesDir?: string;
  /** How the terminal draws images, detected at start; default: no images. */
  images?: ImageCaps;
}

const NO_IMAGES: ImageCaps = {
  protocol: "none",
  tmux: false,
  detail: "none: images not detected",
  cell: null,
};

/** Daemon state the TUI mirrors. Views read these; only the store writes them. */
export interface DaemonMirror {
  player: PlayerSnapshot | null;
  queue: QueueView | null;
  providers: ProviderView[];
  playlists: PlaylistView[];
  groups: GroupView[];
  downloads: DownloadListView | null;
  issues: IssueView[];
  /** Lyrics of the playing track (null while loading or when nothing plays). */
  lyrics: LyricsView | null;
  /** Liked songs total (sidebar count). */
  likedTotal: number | null;
  /** Discord presence (null until `discord.status` answers, or when the daemon can't tell). */
  discord: DiscordView | null;
  /** Internet reachability (null until `network.status` answers). Offline, only local files play. */
  network: NetworkView | null;
  /** Effective config from `config.get`, updated by `config.changed`. */
  config: Config;
}

export interface UiState {
  view: ViewRef;
  /** Views visited before the current one (newest last). */
  back: ViewRef[];
  focus: Focus;
  /** Sidebar cursor (index into sidebar entries). */
  sideIdx: number;
  filter: string;
  /** Which INSERT input has the keys: the `/` filter, the view's own input (Search) or the filter of Zen's drawer. */
  insert: "filter" | "view" | "drawer" | null;
  showInfo: boolean;
  overlay: Overlay | null;
  /** Track ids from the last yank (or queue remove). */
  yank: number[];
  /** Mode-line hint set by the shell (lyrics offset); the engine's unbound-key hint wins. */
  hint: string | null;
  recentSearches: string[];
  /** A progress-bar drag in flight: the fraction under the pointer. */
  dragSeek: number | null;
}

/** What a resource depends on: a notification about it refetches the resource in the background. */
export type Tag =
  "library" | "playlists" | "downloads" | "issues" | "queue" | "providers" | "spotify";

export interface Resource<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  load: () => Promise<T>;
  tags: Tag[];
}

const ALL_TOPICS: Topic[] = [
  "player.state",
  "player.position",
  "track.changed",
  "queue.changed",
  "library.changed",
  "toast",
  "auth.changed",
  "sync.progress",
  "download.progress",
  "config.changed",
  "discord.changed",
  "network.changed",
];

/** Toasts when the internet goes away and comes back (PLAN §23). */
export const OFFLINE_TOAST = "No internet connection: only local files play";
export const ONLINE_TOAST = "Back online";

/** Provider states that mean a login exists: losing it from one of these is an expiry worth a toast. */
const LOGGED_IN: Partial<Record<ProviderView["state"], true>> = { ok: true, expiring: true };

export const SERVICE_LABEL: Record<AccountServiceName, string> = {
  spotify: "Spotify",
  ytmusic: "YT Music",
};

/** Where a track's audio comes from. */
export const SOURCE_LABEL: Record<TrackSource, string> = {
  local: "local",
  ytmusic: "YT Music",
  spotify: "Spotify",
};

/** A track's artists for display. */
export const artistsOf = (t: TrackInfo): string => t.artists.join(", ");

export class Store {
  readonly deps: StoreDeps;
  readonly engine: KeymapEngine;
  theme: Theme;
  glyphs: Glyphs;
  W: number;
  H: number;
  readonly d: DaemonMirror;
  readonly ui: UiState;
  toasts: Toast[] = [];
  readonly messages: Message[] = [];
  /** Bumped on data changes; views' rows are cached per version. */
  dataVersion = 0;
  /** Set once the TUI is leaving (keys are ignored from then on). */
  exiting = false;
  /** Image support detected at start; fixed for the session (a protocol change applies on the next start). */
  readonly images: ImageCaps;
  /** The playing track's album art. */
  readonly art: ArtManager;
  /** The Zen layout: whether it is on, and its state. */
  readonly zen: Zen;
  /** When the playing track changed: the now-playing marquee scrolls from here. */
  marqueeSince = 0;
  /**
   * Changes the last `Sync now (dry run)` planned per linked group, with the group's `baseAt` then: Playlists shows
   * `↻ N changes pending` until a sync moves `baseAt`.
   */
  readonly syncPending = new Map<number, { changes: number; baseAt: number | null }>();
  readonly #listeners = new Set<() => void>();
  #notifyQueued = false;
  readonly #cursors = new Map<string, Cursor>();
  readonly #resources = new Map<string, Resource<unknown>>();
  readonly #paged = new Map<string, { list: PagedList<unknown>; tags: Tag[] }>();
  readonly #viewState = new Map<string, unknown>();
  readonly #likePatch = new Map<number, AccountServiceName[]>();
  #rowsCache: RowsCache | null = null;
  #geo: { key: string; geo: Geometry } | null = null;
  #toastId = 0;
  #inflight = 0;
  readonly #toastTimers = new Map<number, () => void>();
  #refetchQueued = new Set<string>();
  #lyricsFor: number | null = null;
  /** `discord.set` calls in flight: notifications meanwhile would undo the optimistic state. */
  #discordSets = 0;

  constructor(deps: StoreDeps) {
    this.deps = deps;
    this.theme = deps.theme;
    this.glyphs = GLYPHS[deps.config.ui.icons];
    this.W = deps.width;
    this.H = deps.height;
    this.d = {
      player: null,
      queue: null,
      providers: [],
      playlists: [],
      groups: [],
      downloads: null,
      issues: [],
      lyrics: null,
      likedTotal: null,
      discord: null,
      network: null,
      config: deps.config,
    };
    this.ui = {
      view: { id: "liked", arg: "" },
      back: [],
      focus: "main",
      sideIdx: 0,
      filter: "",
      insert: null,
      showInfo: deps.width >= 120 || deps.config.ui.layout === "wide",
      overlay: null,
      yank: [],
      hint: null,
      recentSearches: [],
      dragSeek: null,
    };
    this.engine = new KeymapEngine({
      keymap: deps.config.ui.keymap,
      overrides: deps.overrides,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
      onChange: () => this.touch(),
    });
    this.images = deps.images ?? NO_IMAGES;
    this.art = new ArtManager(this);
    this.zen = new Zen(this);
    if (this.zen.on) this.ui.focus = "right";
  }

  // ── change signal ────────────────────────────────────────────────────────────────────────────────────────────

  /** Call `fn` after state changes (coalesced per microtask). Returns the unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Something visible changed: repaint. */
  touch(): void {
    if (this.#notifyQueued) return;
    this.#notifyQueued = true;
    queueMicrotask(() => {
      this.#notifyQueued = false;
      for (const fn of this.#listeners) fn();
    });
  }

  /** Data changed: rebuild views' rows, then repaint. */
  invalidate(): void {
    this.dataVersion++;
    this.touch();
  }

  now(): number {
    return (this.deps.now ?? Date.now)();
  }

  setTimer(fn: () => void, ms: number): () => void {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  }

  get config(): Config {
    return this.d.config;
  }

  get mode(): Mode {
    return this.engine.state.mode;
  }

  get engineState(): EngineState {
    return this.engine.state;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Subscribe to every topic and load the initial state. Resolves when the first fetches are in. */
  async start(): Promise<void> {
    for (const w of this.deps.warnings ?? []) this.toast(w, "warn");
    const onNotice = (topic: string, params: unknown) => this.#notification(topic, params);
    await this.deps.client.subscribe(ALL_TOPICS, onNotice);
    // On its own: a daemon from before 0.1.3 that still runs doesn't know this topic and refuses the whole request.
    void this.deps.client.subscribe(["ui.mode"], onNotice).catch(() => {});
    if (this.zen.on) this.zen.wake();
    const ui = await this.call("ui.get", { keys: ["ui.last_view", "ui.recent_searches"] });
    const recent = ui?.values["ui.recent_searches"];
    if (Array.isArray(recent))
      this.ui.recentSearches = recent
        .filter((x) => typeof x === "string")
        .slice(0, MAX_RECENT_SEARCHES);
    const last = ui?.values["ui.last_view"];
    if (typeof last === "string") {
      const at = last.indexOf(":");
      const ref = { id: last.slice(0, at), arg: last.slice(at + 1) } as ViewRef;
      if (at > 0 && viewDef(ref.id)) this.ui.view = ref;
    }
    await Promise.all([
      this.#fetch("player"),
      this.#fetch("queue"),
      this.#fetch("providers"),
      this.#fetch("playlists"),
      this.#fetch("downloads"),
      this.#fetch("issues"),
      this.#fetch("config"),
      this.#fetch("liked"),
      this.#fetch("discord"),
      this.#fetch("network"),
    ]);
    this.#syncSideIdx();
    this.view().enter?.(this.ctx());
    if (this.view().insert?.onOpen && !this.zen.on) this.#enterInsert("view");
    this.invalidate();
  }

  dispose(): void {
    this.zen.dispose();
    this.engine.dispose();
    for (const c of this.#toastTimers.values()) c();
    this.#toastTimers.clear();
  }

  /** Leave the TUI (q / Q / palette). */
  exit(code: ExitCode, message: string): void {
    if (this.exiting) return;
    this.exiting = true;
    this.deps.exit(code, message);
  }

  // ── daemon ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Call the daemon; rejects on failure (resources and paged lists, which report errors themselves). */
  async request<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
    this.#inflight++;
    try {
      return await (this.deps.client.call as (m: M, p: Params<M>) => Promise<Result<M>>)(
        method,
        params,
      );
    } finally {
      this.#inflight--;
    }
  }

  /**
   * Call the daemon. Never throws: a failure becomes an error toast (unless `quiet`) and resolves undefined. Key
   * handlers fire these without awaiting.
   */
  async call<M extends Method>(
    method: M,
    params: Params<M>,
    opts: { quiet?: boolean } = {},
  ): Promise<Result<M> | undefined> {
    try {
      return await this.request(method, params);
    } catch (e) {
      if (!opts.quiet) this.toast(errorText(e), "error");
      return undefined;
    }
  }

  /**
   * Resolves once no daemon call is in flight, including the follow-ups replies trigger (refetches after
   * notifications). Tests await this instead of sleeping.
   */
  async idle(): Promise<void> {
    for (let quiet = 0; quiet < 3;) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
      quiet = this.#inflight === 0 && this.#refetchQueued.size === 0 ? quiet + 1 : 0;
    }
  }

  /** Playback position now, interpolated from the last sample while playing. */
  position(): number {
    const p = this.d.player;
    if (!p) return 0;
    const pos =
      p.status === "playing" ? p.positionMs + Math.max(0, this.now() - p.sampledAt) : p.positionMs;
    return p.durationMs ? Math.min(pos, p.durationMs) : pos;
  }

  /** Adopt a player snapshot (reply or notification). */
  setPlayer(p: PlayerSnapshot): void {
    this.d.player = p;
    this.#trackChanged(p.track);
    this.touch();
  }

  /** Adopt a queue view (reply of a queue.* call). */
  setQueue(q: QueueView): void {
    this.d.queue = q;
    this.invalidate();
  }

  /** The services `t` is liked on, with this client's pending like/unlike applied. */
  likedOn(t: TrackInfo): AccountServiceName[] {
    return this.#likePatch.get(t.id) ?? t.liked;
  }

  /** Optimistic like state for `ids` (null removes the patch: the daemon's data is authoritative again). */
  patchLiked(ids: number[], liked: ((id: number) => AccountServiceName[]) | null): void {
    for (const id of ids) {
      if (liked) this.#likePatch.set(id, liked(id));
      else this.#likePatch.delete(id);
    }
    this.invalidate();
  }

  // ── resources (view data) ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Data a view loads once and keeps (refetched in the background when a notification with one of `tags` arrives).
   * Returns the current value (undefined until the first load) and starts the load if needed.
   */
  resource<T>(key: string, load: () => Promise<T>, tags: Tag[] = []): Resource<T> {
    let r = this.#resources.get(key) as Resource<T> | undefined;
    if (!r) {
      r = { data: undefined, error: undefined, loading: false, load, tags };
      this.#resources.set(key, r as Resource<unknown>);
      this.#loadResource(r);
    }
    return r;
  }

  /**
   * Spotify as a source (`spotify.devices`, Settings and Accounts): loaded on first use, refetched on a login change or
   * a `sources.*` change. `fresh` refetches it now (entering a view: devices come and go).
   */
  spotifySource(fresh = false): Resource<SpotifySourceView> {
    const r = this.resource("spotify", () => this.request("spotify.devices", {}), ["spotify"]);
    if (fresh && !r.loading) this.#loadResource(r);
    return r;
  }

  /** A paged list (windows of 200) shared under `key`; refreshed when a notification with one of `tags` arrives. */
  paged<T>(
    key: string,
    fetch: (offset: number, limit: number) => Promise<{ items: T[]; total: number }>,
    tags: Tag[] = [],
  ): PagedList<T> {
    let p = this.#paged.get(key);
    if (!p) {
      const list = new PagedList<T>(
        fetch,
        () => this.invalidate(),
        (e) => this.toast(errorText(e), "error"),
      );
      p = { list: list as PagedList<unknown>, tags };
      this.#paged.set(key, p);
    }
    return p.list as PagedList<T>;
  }

  /** Session-lived state of a view (search query, settings cursor, …). */
  viewState<T>(key: string, init: () => T): T {
    if (!this.#viewState.has(key)) this.#viewState.set(key, init());
    return this.#viewState.get(key) as T;
  }

  #loadResource<T>(r: Resource<T>): void {
    r.loading = true;
    r.load().then(
      (data) => {
        r.data = data;
        r.error = undefined;
        r.loading = false;
        this.invalidate();
      },
      (e) => {
        r.error = e;
        r.loading = false;
        this.toast(errorText(e), "error");
      },
    );
  }

  /** Refetch every resource and paged list tagged `tag` (keeps showing the old data until the new arrives). */
  refresh(tag: Tag): void {
    for (const r of this.#resources.values()) if (r.tags.includes(tag)) this.#loadResource(r);
    for (const p of this.#paged.values()) if (p.tags.includes(tag)) p.list.refresh();
  }

  // ── views, rows, cursor ──────────────────────────────────────────────────────────────────────────────────────

  view(): ViewDef {
    return viewDef(this.ui.view.id)!;
  }

  ctx(): ViewCtx {
    return { store: this, ref: this.ui.view };
  }

  geo(): Geometry {
    const layout = this.config.ui.layout;
    const { zen } = this;
    const key = `${this.W}x${this.H}:${zen.on ? `zen:${zen.drawerOpen}` : `${this.ui.showInfo}:${layout}`}`;
    if (this.#geo?.key !== key)
      this.#geo = {
        key,
        geo: zen.on
          ? zen.geometry(this.W, this.H)
          : geometry(this.W, this.H, { showInfo: this.ui.showInfo, layout }),
      };
    return this.#geo.geo;
  }

  resize(W: number, H: number): void {
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.#panesChanged();
  }

  /** The panes on screen changed (size, layout): a pane that went away can't keep the focus; rows re-layout. */
  #panesChanged(): void {
    const g = this.geo();
    const gone =
      (this.ui.focus === "side" && g.SW === 0) || (this.ui.focus === "right" && g.RW === 0);
    if (gone && !this.zen.on) this.ui.focus = "main";
    this.invalidate();
  }

  /** Every row of the current view (unfiltered). */
  allRows(): Row[] {
    this.#rows();
    return this.#rowsCache!.all;
  }

  /** The current view's rows with the filter applied: what the list shows and the cursor indexes. */
  rows(): Row[] {
    this.#rows();
    return this.#rowsCache!.rows;
  }

  #rows(): void {
    // Item rows lay out their segments for the list width, so a resize or the info pane rebuilds them.
    const key = `${viewKey(this.ui.view)}@${this.geo().iw}`;
    let c = this.#rowsCache;
    const before = c?.key === key && c.filter === this.ui.filter ? c.rows : null;
    if (c && c.key === key && c.version === this.dataVersion && c.filter === this.ui.filter) return;
    if (!c || c.key !== key || c.version !== this.dataVersion) {
      const all = this.view().rows?.(this.ctx()) ?? [];
      // The same array again (a paged list filled in a window): the filter state carries over.
      if (c && c.key === key && c.all === all) c.version = this.dataVersion;
      else {
        c = {
          key,
          version: this.dataVersion,
          all,
          seen: null,
          lower: [],
          kept: new Map(),
          filter: "",
          rows: all,
        };
        this.#rowsCache = c;
      }
    }
    c.filter = this.ui.filter;
    c.rows = c.filter ? filterRows(c, c.filter.toLowerCase()) : c.all;
    if (before && before !== c.rows && this.view().follow) follow(this.cursor(), before, c.rows);
  }

  cursor(ref: ViewRef = this.ui.view): Cursor {
    const key = viewKey(ref);
    let c = this.#cursors.get(key);
    if (!c) {
      c = newCursor();
      this.#cursors.set(key, c);
    }
    return c;
  }

  /** The cursor row (snapped off headers). */
  currentRow(): SelectableRow | undefined {
    const rows = this.rows();
    const c = this.cursor();
    c.cur = snap(rows, c.cur);
    const r = rows[c.cur];
    return r && r.type !== "header" ? r : undefined;
  }

  /** Selected rows (the anchor range, or the cursor row). */
  selectedRows(): SelectableRow[] {
    const rows = this.rows();
    return selection(rows, this.cursor()).map((i) => rows[i] as SelectableRow);
  }

  selectedTracks(): TrackRow[] {
    return this.selectedRows().filter((r): r is TrackRow => r.type === "track");
  }

  /**
   * Tracks an action applies to (like, download, fix match): the selection when the main pane has focus and it holds
   * tracks, else the playing track.
   */
  targetTracks(): TrackInfo[] {
    if (this.ui.focus === "main") {
      const sel = this.selectedTracks();
      if (sel.length) return sel.map((r) => r.track);
    }
    const t = this.d.player?.track;
    return t ? [t] : [];
  }

  /** Open a view (DemoSpec §3 `goView`): clears the filter, NORMAL mode, focus main, persists the last view. */
  goView(ref: ViewRef, opts: { keepFocus?: boolean } = {}): void {
    if (!viewDef(ref.id)) return;
    if (this.zen.on && opensOnStage(this, ref)) {
      this.touch();
      return;
    }
    if (viewKey(ref) !== viewKey(this.ui.view)) {
      this.ui.back.push(this.ui.view);
      if (this.ui.back.length > 50) this.ui.back.shift();
    }
    this.ui.view = ref;
    this.ui.filter = "";
    this.ui.insert = null;
    this.ui.overlay = null;
    this.engine.setMode("NORMAL");
    this.cursor().anchor = null;
    if (this.zen.on) this.zen.viewOpened();
    else if (!opts.keepFocus) this.ui.focus = "main";
    this.#syncSideIdx();
    const def = this.view();
    def.enter?.(this.ctx());
    if (def.insert?.onOpen) this.#enterInsert("view");
    void this.call("ui.set", { key: "ui.last_view", value: viewKey(ref) }, { quiet: true });
    this.invalidate();
  }

  /** Enter INSERT for the filter or the view's input. */
  enterInsert(kind: "filter" | "view" | "drawer"): void {
    this.#enterInsert(kind);
    this.touch();
  }

  #enterInsert(kind: "filter" | "view" | "drawer"): void {
    this.ui.insert = kind;
    this.ui.focus = kind === "drawer" ? "side" : "main";
    this.engine.setMode("INSERT");
  }

  /** Leave INSERT/COMMAND/VISUAL/SELECT for NORMAL. */
  normal(): void {
    this.ui.insert = null;
    this.engine.setMode("NORMAL");
    this.touch();
  }

  /** Remember a search query (palette and Search's empty state), newest first, persisted in the daemon. */
  addRecentSearch(q: string): void {
    const t = q.trim();
    if (!t) return;
    this.ui.recentSearches = [t, ...this.ui.recentSearches.filter((x) => x !== t)].slice(
      0,
      MAX_RECENT_SEARCHES,
    );
    void this.call(
      "ui.set",
      { key: "ui.recent_searches", value: this.ui.recentSearches },
      { quiet: true },
    );
    this.touch();
  }

  #syncSideIdx(): void {
    const i = sidebarEntries(this).findIndex(
      (e) => e.view && viewKey(e.view) === viewKey(this.ui.view),
    );
    if (i >= 0) this.ui.sideIdx = i;
  }

  // ── toasts, dialogs, extension points ────────────────────────────────────────────────────────────────────────

  /**
   * Show a toast (DemoSpec §4.4) and log it in Messages. With `action`, Enter runs it while the toast shows; like
   * errors, such a toast stays until it is used or dismissed with Esc.
   */
  toast(text: string, level: ToastLevel = "info", extra: Pick<Toast, "action" | "tag"> = {}): void {
    const { action } = extra;
    const t: Toast = { id: ++this.#toastId, level, text, at: this.now(), ...extra };
    this.toasts.push(t);
    this.messages.push({ at: t.at, level, text });
    if (this.messages.length > MAX_MESSAGES)
      this.messages.splice(0, this.messages.length - MAX_MESSAGES);
    if (level !== "error" && !action)
      this.#toastTimers.set(
        t.id,
        this.setTimer(() => this.#dropToast(t.id), TOAST_MS),
      );
    this.touch();
  }

  /** The toasts on screen: the newest MAX_TOASTS. */
  visibleToasts(): Toast[] {
    return this.toasts.slice(-MAX_TOASTS);
  }

  /** Enter while a toast with an action shows: run the newest one and drop it. False when none shows. */
  runToastAction(): boolean {
    const t = this.visibleToasts().findLast((x) => x.action);
    if (!t) return false;
    this.clickToast(t);
    return true;
  }

  /** Drop a toast, running what it offers. */
  clickToast(t: Toast): void {
    this.#dropToast(t.id);
    t.action?.(this);
  }

  /** Esc with nothing else to cancel: error toasts and toasts waiting for Enter go away. */
  dismissErrors(): boolean {
    const before = this.toasts.length;
    this.toasts = this.toasts.filter((t) => t.level !== "error" && !t.action);
    this.touch();
    return this.toasts.length !== before;
  }

  #dropToast(id: number): void {
    this.#toastTimers.delete(id);
    this.toasts = this.toasts.filter((t) => t.id !== id);
    this.touch();
  }

  openDialog(dialog: Dialog): void {
    this.ui.overlay = { kind: "dialog", dialog };
    this.touch();
  }

  closeOverlay(): void {
    if (this.ui.overlay?.kind === "palette") this.engine.setMode("NORMAL");
    this.ui.overlay = null;
    this.touch();
  }

  // ── input ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** One normalized key from the terminal. */
  key(k: Key): void {
    if (this.exiting) return;
    if (this.zen.on) this.zen.wake();
    handleKey(this, k);
    this.touch();
  }

  /** Run an action (keys, palette, mouse). */
  run(action: ActionId, count = 1): void {
    if (this.exiting) return;
    this.ui.hint = null;
    runAction(this, action, count);
    this.touch();
  }

  // ── notifications ────────────────────────────────────────────────────────────────────────────────────────────

  #notification(topic: string, params: unknown): void {
    switch (topic as keyof Notifications) {
      case "player.state":
        this.setPlayer(params as Notifications["player.state"]);
        return;
      case "player.position": {
        const p = params as Notifications["player.position"];
        if (this.d.player)
          this.d.player = {
            ...this.d.player,
            positionMs: p.positionMs,
            durationMs: p.durationMs,
            sampledAt: p.sampledAt,
          };
        this.touch();
        return;
      }
      case "track.changed": {
        const p = params as Notifications["track.changed"];
        if (this.d.player) this.d.player = { ...this.d.player, track: p.track, index: p.index };
        this.#trackChanged(p.track);
        this.#refetch("queue");
        this.invalidate();
        return;
      }
      case "queue.changed":
        this.#refetch("queue");
        return;
      case "library.changed": {
        const p = params as Notifications["library.changed"];
        if (p.kind === "sync") this.#likePatch.clear();
        this.#refetch("liked");
        if (p.kind === "download") this.#refetch("downloads");
        this.refresh("library");
        return;
      }
      case "toast": {
        const p = params as Notifications["toast"];
        this.toast(p.text, p.level);
        return;
      }
      case "auth.changed": {
        const p = params as Notifications["auth.changed"];
        const i = this.d.providers.findIndex((x) => x.id === p.id);
        this.#loginExpiry(i >= 0 ? this.d.providers[i]! : null, p);
        if (i >= 0) this.d.providers[i] = p;
        else this.d.providers.push(p);
        this.refresh("providers");
        this.refresh("spotify");
        this.invalidate();
        return;
      }
      case "sync.progress": {
        const p = params as Notifications["sync.progress"];
        if (p.phase === "done" || p.phase === "failed") {
          this.#refetch("playlists");
          this.#refetch("issues");
          this.#refetch("liked");
          this.refresh("playlists");
          this.refresh("issues");
          this.refresh("library");
        }
        return;
      }
      case "download.progress":
        this.#downloadProgress(params as Notifications["download.progress"]);
        return;
      case "config.changed": {
        const p = params as Notifications["config.changed"];
        this.#configChanged(p.key, p.value);
        return;
      }
      case "discord.changed":
        if (this.#discordSets) return;
        this.d.discord = params as Notifications["discord.changed"];
        this.invalidate();
        return;
      case "network.changed":
        this.#setNetwork(params as Notifications["network.changed"]);
        return;
      case "ui.mode": {
        const on = (params as Notifications["ui.mode"]).mode === "zen";
        if (on !== this.zen.on) toggleZen(this, on);
        return;
      }
    }
  }

  /** Adopt the network state; a change (not the first answer) toasts once. */
  #setNetwork(n: NetworkView): void {
    const was = this.d.network?.online;
    this.d.network = n;
    if (was !== undefined && was !== n.online)
      this.toast(n.online ? ONLINE_TOAST : OFFLINE_TOAST, n.online ? "info" : "warn");
    this.invalidate();
  }

  /**
   * A login that dies while the TUI runs (PLAN §23): one toast naming the account, Enter opens it in Accounts. Only
   * the step from logged in to `needs-login` toasts, so a repeated notice of the same expiry stays quiet, and so does
   * a provider that was never logged in. Logging in again takes the toast away.
   */
  #loginExpiry(prev: ProviderView | null, p: ProviderView): void {
    const tag = `login:${p.id}`;
    if (LOGGED_IN[p.state]) {
      this.toasts = this.toasts.filter((t) => t.tag !== tag);
      return;
    }
    if (p.state !== "needs-login" || !prev || !LOGGED_IN[prev.state]) return;
    const who = p.account?.name ?? prev.account?.name;
    this.toast(
      `${providerName(p.id)}: the login${who ? ` for ${who}` : ""} expired · Enter opens Accounts`,
      "warn",
      { tag, action: (s) => openAccount(s, p.id) },
    );
  }

  #downloadProgress(p: Notifications["download.progress"]): void {
    const list = this.d.downloads;
    const job = list?.jobs.find((j) => j.id === p.id);
    if (!list || !job) {
      this.#refetch("downloads");
      return;
    }
    if (job.status !== p.status) {
      list.counts[job.status as DownloadStatus]--;
      list.counts[p.status]++;
    }
    Object.assign(job, p);
    this.invalidate();
  }

  #configChanged(key: string, value: unknown): void {
    setPath(this.d.config, key, value);
    if (key.startsWith("sources.")) this.refresh("spotify");
    switch (key) {
      case "ui.theme":
        void this.deps.loadTheme(String(value)).then(
          (t) => {
            this.theme = t;
            this.invalidate();
          },
          (e) => this.toast(errorText(e), "error"),
        );
        break;
      case "ui.icons":
        this.glyphs = GLYPHS[this.config.ui.icons] ?? this.glyphs;
        break;
      case "ui.keymap":
        void this.deps.loadOverrides(this.config.ui.keymap).then(({ overrides, problems }) => {
          this.engine.setKeymap(this.config.ui.keymap, overrides);
          this.ui.insert = null;
          for (const p of problems) this.toast(p, "warn");
          this.touch();
        });
        break;
      case "ui.mode":
        this.zen.switchTo(value === "zen");
        break;
      case "ui.layout":
        // `wide` means the info pane whenever it fits: bring it back if it was toggled off.
        if (value === "wide") this.ui.showInfo = true;
        this.#panesChanged();
        break;
    }
    this.invalidate();
  }

  #trackChanged(t: TrackInfo | null): void {
    const id = t?.id ?? null;
    if (id === this.#lyricsFor) return;
    this.#lyricsFor = id;
    this.marqueeSince = this.now();
    this.d.lyrics = null;
    if (id === null) return;
    void this.call("lyrics.get", { trackId: id }, { quiet: true }).then((l) => {
      if (l && this.#lyricsFor === id) {
        this.d.lyrics = l;
        this.touch();
      }
    });
  }

  /** Set the playing track's lyrics offset (right pane ↑/↓, palette). */
  lyricsOffset(deltaMs: number): void {
    const l = this.d.lyrics;
    if (!l) return;
    const ms = Math.max(-60_000, Math.min(60_000, l.offsetMs + deltaMs));
    this.d.lyrics = { ...l, offsetMs: ms };
    void this.call("lyrics.offset", { trackId: l.trackId, ms }).then((r) => {
      if (r && this.#lyricsFor === r.trackId) this.d.lyrics = r;
      this.touch();
    });
    this.touch();
  }

  /**
   * Change Discord presence (`enabled` on/off, `private` mode) through `discord.set`: the mirror shows the change at
   * once, the reply reconciles it, a toast says what happened. A failed call puts the old state back.
   */
  setDiscord(patch: { enabled?: boolean; private?: boolean }): void {
    const prev = this.d.discord;
    if (prev) {
      const enabled = patch.enabled ?? prev.enabled;
      const priv = patch.private ?? prev.private;
      // Whether Discord answers is only known from the reply: until then a visible presence is "searching".
      const state = !enabled
        ? "off"
        : priv
          ? "private"
          : prev.state === "connected"
            ? "connected"
            : "searching";
      this.d.discord = {
        enabled,
        private: priv,
        state,
        activity: state === "connected" ? prev.activity : null,
      };
    }
    this.#discordSets++;
    this.invalidate();
    void this.call("discord.set", patch).then((r) => {
      this.#discordSets--;
      if (!r) {
        if (!this.#discordSets) {
          this.d.discord = prev;
          this.#refetch("discord");
        }
        this.invalidate();
        return;
      }
      if (!this.#discordSets) this.d.discord = r;
      this.toast(discordToast(patch, r));
      this.invalidate();
    });
  }

  /** Coalesce refetches of a mirrored part (several notifications in a burst → one call). */
  #refetch(what: Parameters<Store["refetchNow"]>[0]): void {
    if (this.#refetchQueued.has(what)) return;
    this.#refetchQueued.add(what);
    queueMicrotask(() => {
      this.#refetchQueued.delete(what);
      void this.#fetch(what);
    });
  }

  /** Fetch one mirrored part now (tests, reconcile after a failed optimistic update). */
  refetchNow(
    what:
      | "player"
      | "queue"
      | "providers"
      | "playlists"
      | "downloads"
      | "issues"
      | "config"
      | "liked"
      | "discord"
      | "network",
  ): Promise<void> {
    return this.#fetch(what);
  }

  async #fetch(what: Parameters<Store["refetchNow"]>[0]): Promise<void> {
    const opts = { quiet: true };
    switch (what) {
      case "player": {
        const p = await this.call("player.state", {}, opts);
        if (p) this.setPlayer(p);
        return;
      }
      case "queue": {
        const q = await this.call("queue.list", {}, opts);
        if (q) this.setQueue(q);
        return;
      }
      case "providers": {
        const r = await this.call("providers.list", {}, opts);
        if (r) this.d.providers = r.providers;
        break;
      }
      case "playlists": {
        const r = await this.call("playlists.list", {}, opts);
        if (r) {
          this.d.playlists = r.playlists;
          this.d.groups = r.groups;
        }
        break;
      }
      case "downloads": {
        const r = await this.call("downloads.list", {}, opts);
        if (r) this.d.downloads = r;
        break;
      }
      case "issues": {
        const r = await this.call("sync.issues", {}, opts);
        if (r) this.d.issues = r.issues;
        break;
      }
      case "config": {
        const r = await this.call("config.get", {}, opts);
        if (r) {
          const prev = this.d.config;
          this.d.config = r.config as Config;
          // The daemon's file may differ from what this process loaded at startup.
          if (prev.ui.icons !== this.config.ui.icons) this.glyphs = GLYPHS[this.config.ui.icons];
          if (prev.ui.mode !== this.config.ui.mode)
            this.zen.switchTo(this.config.ui.mode === "zen");
          if (prev.ui.keymap !== this.config.ui.keymap)
            this.#configChanged("ui.keymap", this.config.ui.keymap);
        }
        break;
      }
      case "liked": {
        const r = await this.call("library.tracks", { view: "liked", limit: 1 }, opts);
        if (r) this.d.likedTotal = r.total;
        break;
      }
      case "discord": {
        const r = await this.call("discord.status", {}, opts);
        if (r && !this.#discordSets) this.d.discord = r;
        break;
      }
      case "network": {
        const r = await this.call("network.status", {}, opts);
        if (r) this.#setNetwork(r);
        return;
      }
    }
    this.invalidate();
  }
}

/** What a `discord.set` did, in words (`v` is the daemon's answer). */
function discordToast(patch: { enabled?: boolean; private?: boolean }, v: DiscordView): string {
  if (patch.enabled === false) return "Discord presence off";
  const waiting = v.state === "searching" ? " · shown when Discord starts" : "";
  if (patch.enabled === true) {
    if (v.private) return "Discord presence on · private mode hides it";
    return v.state === "connected" ? "Connected to Discord" : `Discord presence on${waiting}`;
  }
  if (!v.enabled)
    return `Discord private mode ${v.private ? "on" : "off"} · presence is off anyway`;
  return v.private
    ? "Discord presence hidden (private mode)"
    : `Discord presence visible again${waiting}`;
}

/**
 * A view's rows for one list width, and what the `/` filter keeps of them. Paged lists hand back the same array with
 * windows filled in as they land: only the rows that changed since are lowercased and tested again, so a window
 * arriving in a 100k-row filtered list costs its own rows.
 */
interface RowsCache {
  key: string;
  version: number;
  all: Row[];
  /** `all` as last seen (to spot the rows a paged list filled in since); null until a filter runs. */
  seen: Row[] | null;
  /** Lowercased `match` per row ("" for headers and loading rows). */
  lower: string[];
  /** Per lowercased query, 1 for each row it keeps: typing tests only what the shorter query kept. */
  kept: Map<string, Uint8Array>;
  filter: string;
  rows: Row[];
}

function keeps(r: Row, q: string, lower: string): number {
  return r.type === "header" ? 1 : r.type !== "loading" && fuzzyHas(q, lower) ? 1 : 0;
}

/** Bring the filter state up to date with `c.all` (rows a paged list filled in since the last filter). */
function syncFilter(c: RowsCache): void {
  const { all } = c;
  if (!c.seen || c.seen.length !== all.length) {
    c.seen = [...all];
    c.lower = all.map((r) =>
      r.type === "header" || r.type === "loading" ? "" : r.match.toLowerCase(),
    );
    c.kept.clear();
    return;
  }
  for (let i = 0; i < all.length; i++) {
    const r = all[i]!;
    if (r === c.seen[i]) continue;
    c.seen[i] = r;
    c.lower[i] = r.type === "header" || r.type === "loading" ? "" : r.match.toLowerCase();
    for (const [q, ok] of c.kept) ok[i] = keeps(r, q, c.lower[i]!);
  }
}

/** Rows of `c.all` the `/` filter `q` (lowercased) keeps: headers always, loading rows never. */
function filterRows(c: RowsCache, q: string): Row[] {
  syncFilter(c);
  let ok = c.kept.get(q);
  if (!ok) {
    let base: Uint8Array | null = null;
    let baseLen = 0;
    for (const [k, v] of c.kept)
      if (k.length > baseLen && q.startsWith(k)) {
        base = v;
        baseLen = k.length;
      }
    ok = new Uint8Array(c.all.length);
    for (let i = 0; i < c.all.length; i++)
      if (!base || base[i]) ok[i] = keeps(c.all[i]!, q, c.lower[i]!);
    c.kept.set(q, ok);
  }
  const rows: Row[] = [];
  for (let i = 0; i < c.all.length; i++) if (ok[i]) rows.push(c.all[i]!);
  return rows;
}

/** Sidebar entry (DemoSpec §2.2). */
export interface SideEntry {
  kind: "entry" | "header" | "sep" | "playlist";
  label: string;
  icon: string;
  view?: ViewRef;
  /** Count or badge on the right. */
  right?: string;
  rightColor?: "spot" | "ytm" | "ok" | "text_dim";
}

/** Badge of an account playlist or linked group: S, Y or S+Y (DemoSpec §3.4). */
export function badgeOf(services: readonly AccountServiceName[]): string {
  const s = services.includes("spotify");
  const y = services.includes("ytmusic");
  return s && y ? "S+Y" : s ? "S" : y ? "Y" : "L";
}

/** Sidebar playlists: linked groups first-class (their members are folded into them), then the other playlists. */
export function sidebarPlaylists(s: Store): { name: string; badge: string; ref: ViewRef }[] {
  const grouped = new Set(s.d.groups.flatMap((g) => g.members.map((m) => m.id)));
  const out: { name: string; badge: string; ref: ViewRef; order: number }[] = [];
  for (const g of s.d.groups) {
    const first = Math.min(...g.members.map((m) => s.d.playlists.findIndex((p) => p.id === m.id)));
    out.push({
      name: g.name,
      badge: badgeOf(g.members.map((m) => m.service)),
      ref: { id: "playlist", arg: `g${g.id}` },
      order: first < 0 ? Number.MAX_SAFE_INTEGER : first,
    });
  }
  s.d.playlists.forEach((p, i) => {
    if (!grouped.has(p.id))
      out.push({
        name: p.name,
        badge: badgeOf([p.service]),
        ref: { id: "playlist", arg: String(p.id) },
        order: i,
      });
  });
  return out.sort((a, b) => a.order - b.order).map(({ order: _o, ...e }) => e);
}

export function sidebarEntries(s: Store): SideEntry[] {
  const g = s.glyphs;
  const q = s.d.queue;
  const remaining = q ? Math.max(0, q.items.length - q.index - 1) : 0;
  const dl = s.d.downloads ? s.d.downloads.counts.running + s.d.downloads.counts.queued : 0;
  const issues = s.d.issues.length;
  const entry = (label: string, icon: string, id: ViewRef["id"], right?: string): SideEntry => ({
    kind: "entry",
    label,
    icon,
    view: { id, arg: "" },
    ...(right ? { right } : {}),
  });
  return [
    entry("Search", g.search, "search"),
    { kind: "header", label: "Library", icon: "" },
    entry("Liked songs", g.heart, "liked", s.d.likedTotal === null ? "" : String(s.d.likedTotal)),
    entry("Albums", g.albums, "albums"),
    entry("Artists", g.artists, "artists"),
    entry("Local files", g.local, "local"),
    { kind: "header", label: "Playlists", icon: "", view: { id: "playlists", arg: "" } },
    ...sidebarPlaylists(s).map((p): SideEntry => ({
      kind: "playlist",
      label: p.name,
      icon: g.dot,
      view: p.ref,
      right: p.badge,
      rightColor: p.badge === "Y" ? "ytm" : p.badge === "L" ? "ok" : "spot",
    })),
    { kind: "sep", label: "", icon: "" },
    entry("Queue", g.queue, "queue", String(remaining)),
    entry("Downloads", g.dl, "downloads", dl ? String(dl) : ""),
    entry("Sync review", g.review, "sync", issues ? String(issues) : ""),
    entry("Accounts", g.accounts, "accounts"),
    entry("Settings", g.settings, "settings"),
  ];
}

/** Sidebar rows the cursor can stop on: entries, playlists, and headers that open a view (PLAYLISTS). */
export const sideSelectable = (e: SideEntry): boolean => e.view !== undefined;

/** Set a dotted config key in place (config.changed). */
function setPath(obj: object, key: string, value: unknown): void {
  const parts = key.split(".");
  let node = obj as Record<string, unknown>;
  for (const p of parts.slice(0, -1)) {
    if (typeof node[p] !== "object" || node[p] === null) node[p] = {};
    node = node[p] as Record<string, unknown>;
  }
  node[parts.at(-1)!] = value;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
