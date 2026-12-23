import * as v from "valibot";

/** valibot schemas for every method's params (PLAN §11). The daemon validates with these; types derive from them. */

const id = v.pipe(v.number(), v.integer(), v.minValue(1));
const index = v.pipe(v.number(), v.integer(), v.minValue(0));
export const HitKindSchema = v.picklist(["track", "album", "artist"]);
export const TopicSchema = v.picklist([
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
  "ui.mode",
]);
/** The TUI's layouts (`ui.mode`). */
export const UiModeSchema = v.picklist(["classic", "zen"]);
export type UiMode = v.InferOutput<typeof UiModeSchema>;
export const DownloadFormatSchema = v.picklist(["opus", "m4a", "mp3"]);
export const DownloadStatusSchema = v.picklist(["queued", "running", "done", "failed", "canceled"]);
export const SearchSourceSchema = v.picklist(["local", "ytmusic"]);
/** Services whose account library wv pulls (PLAN §7). */
export const AccountServiceSchema = v.picklist(["spotify", "ytmusic"]);
export const AccountProviderSchema = v.picklist(["spotify-web", "spotify-api", "ytmusic"]);
export const LoginMethodSchema = v.picklist(["browser", "import", "paste", "oauth"]);
/** Any browser found on the machine (src/tools/browsers.ts), so not a fixed list. */
export const BrowserNameSchema = v.pipe(v.string(), v.regex(/^[a-z0-9]+(-[a-z0-9]+)*$/));
/**
 * A catalog item by id, a provider item by ref (`ytmusic:<kind>:<id>`) that the daemon imports on use, a stored
 * account playlist, or the liked union (optionally one service's likes).
 */
const target = v.union([
  v.object({ kind: HitKindSchema, id }),
  v.object({ ref: v.pipe(v.string(), v.regex(/^ytmusic:(track|album|artist):.+$/)) }),
  v.object({ playlist: id }),
  /** A linked playlist group: the deduped union of its playlists (PLAN §7.3 `view`). */
  v.object({ group: id }),
  v.object({ liked: v.literal(true), service: v.optional(AccountServiceSchema) }),
]);
const trackTarget = v.union([
  v.object({ kind: v.literal("track"), id }),
  v.object({ ref: v.pipe(v.string(), v.regex(/^ytmusic:track:.+$/)) }),
]);
export const GroupModeSchema = v.picklist(["view", "mirror", "push"]);
export const IssueActionSchema = v.picklist(["skip", "retry", "link"]);
/**
 * Environment of the client that asked for a login: the daemon may run detached (or under systemd) without a display,
 * but the login browser has to open on the user's screen and reach their keyring.
 */
const clientEnv = v.record(
  v.picklist([
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_TYPE",
    "DBUS_SESSION_BUS_ADDRESS",
  ]),
  v.string(),
);
const loginId = v.pipe(v.string(), v.minLength(1));
const queuePosition = v.union([v.picklist(["next", "end"]), index]);

export const ParamSchemas = {
  "system.hello": v.object({
    client: v.picklist(["cli", "tui", "ext"]),
    version: v.string(),
    protocol: v.pipe(v.number(), v.integer()),
  }),
  "system.shutdown": v.optional(v.object({}), {}),
  "events.subscribe": v.object({ topics: v.array(TopicSchema) }),
  "network.status": v.optional(v.object({}), {}),
  /** Switch open TUIs to a layout for their session (`wv ui`). */
  "ui.mode": v.object({ mode: UiModeSchema }),
  "player.state": v.optional(v.object({}), {}),
  "player.play": v.optional(
    v.object({
      target: v.optional(target),
      trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
      /** Index into trackIds / the expanded target to start at. */
      startIndex: v.optional(index),
      /** Without target/trackIds: jump to this item of the current queue (the queue stays as it is). */
      index: v.optional(index),
      atMs: v.optional(index),
      shuffle: v.optional(v.boolean()),
    }),
    {},
  ),
  "player.pause": v.optional(v.object({}), {}),
  "player.toggle": v.optional(v.object({}), {}),
  "player.stop": v.optional(v.object({}), {}),
  "player.next": v.optional(v.object({}), {}),
  "player.prev": v.optional(v.object({}), {}),
  "player.seek": v.union([
    v.object({ ms: index }),
    v.object({ deltaMs: v.pipe(v.number(), v.integer()) }),
    v.object({ fraction: v.pipe(v.number(), v.minValue(0), v.maxValue(1)) }),
  ]),
  "player.volume": v.union([
    v.object({ value: v.pipe(v.number(), v.minValue(0), v.maxValue(100)) }),
    v.object({ delta: v.pipe(v.number(), v.minValue(-100), v.maxValue(100)) }),
  ]),
  "player.mute": v.optional(v.object({ on: v.optional(v.boolean()) }), {}),
  "player.shuffle": v.optional(v.object({ on: v.optional(v.boolean()) }), {}),
  "player.repeat": v.optional(
    v.object({ mode: v.optional(v.picklist(["off", "one", "all", "cycle"])) }),
    {},
  ),
  "queue.list": v.optional(v.object({}), {}),
  "queue.add": v.object({
    target: v.optional(target),
    trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
    position: v.optional(queuePosition, "end"),
  }),
  "queue.remove": v.object({ indices: v.pipe(v.array(index), v.minLength(1)) }),
  "queue.move": v.object({ from: index, to: index }),
  "queue.clear": v.optional(v.object({}), {}),
  "queue.undo": v.optional(v.object({}), {}),
  "queue.redo": v.optional(v.object({}), {}),
  "library.search": v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    types: v.optional(v.array(HitKindSchema)),
    /** Where to search; default: the local catalog plus every enabled provider. */
    providers: v.optional(v.pipe(v.array(SearchSourceSchema), v.minLength(1))),
    limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)), 20),
  }),
  "library.scan": v.optional(v.object({ full: v.optional(v.boolean()) }), {}),
  "library.stats": v.optional(v.object({}), {}),
  /**
   * Catalog track lists: `liked` (the union across services unless `service`, newest first), `local` (tracks with a
   * file, by artist/album/track), `album` (`id`, in track order) or `artist` (`id`, by album then track).
   */
  "library.tracks": v.pipe(
    v.object({
      view: v.picklist(["liked", "local", "album", "artist"]),
      id: v.optional(id),
      service: v.optional(AccountServiceSchema),
      offset: v.optional(index, 0),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 100),
    }),
    v.check(
      (p) => (p.view === "album" || p.view === "artist") === (p.id !== undefined),
      "album and artist views need an id; the others take none",
    ),
  ),
  /** Albums of the catalog, by album artist then title. */
  "library.albums": v.optional(
    v.object({
      offset: v.optional(index, 0),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 200),
    }),
    {},
  ),
  /** Artists credited on catalog tracks, by name. */
  "library.artists": v.optional(
    v.object({
      offset: v.optional(index, 0),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 200),
    }),
    {},
  ),
  /**
   * Cover art of a track sized to `width`×`height` px (PNG, aspect kept, never upscaled past the source), from the
   * best source: the album art URL (Spotify art first), else the local file's embedded art or folder cover.
   */
  "art.get": v.object({
    trackId: id,
    width: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2048)),
    height: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2048)),
  }),
  /** Lyrics of a track: cached, else looked up (LRCLIB, PLAN §21). */
  "lyrics.get": v.object({ trackId: id }),
  /** Set the track's lyrics offset (ms, kept across sessions). */
  "lyrics.offset": v.object({
    trackId: id,
    ms: v.pipe(v.number(), v.integer(), v.minValue(-60_000), v.maxValue(60_000)),
  }),
  /** YouTube Music candidates for a track with their score breakdown (stored ones unless `refresh`). */
  "match.candidates": v.object({ trackId: id, refresh: v.optional(v.boolean()) }),
  /** Play 10 s of a candidate video, then go back to what was playing (paused as it was). */
  "match.preview": v.object({
    videoId: v.pipe(v.string(), v.minLength(1)),
    seconds: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(30)), 10),
  }),
  "config.get": v.optional(v.object({}), {}),
  /** Set one key (dotted path, e.g. "ui.keymap") in config.toml, keeping the file's comments and layout. */
  "config.set": v.object({
    key: v.pipe(v.string(), v.regex(/^[a-z_]+(\.[a-z_]+)+$/)),
    value: v.unknown(),
  }),
  /** UI state the TUI keeps in the daemon's database (recent searches, last view, …); keys start with "ui.". */
  "ui.get": v.object({
    keys: v.pipe(v.array(v.pipe(v.string(), v.startsWith("ui."))), v.minLength(1)),
  }),
  "ui.set": v.object({ key: v.pipe(v.string(), v.startsWith("ui.")), value: v.unknown() }),
  /** Spotify devices the account can play on now (`sources.spotify.device` picks one by name). */
  "spotify.devices": v.optional(v.object({}), {}),
  /** librespot's `--onevent` hook reports what it plays: the event name and its environment variables. */
  "librespot.event": v.object({ event: v.string(), vars: v.record(v.string(), v.string()) }),
  "discord.status": v.optional(v.object({}), {}),
  /** `enabled` is the config key `discord.enabled`; `private` hides presence until turned off (kept across restarts). */
  "discord.set": v.object({ enabled: v.optional(v.boolean()), private: v.optional(v.boolean()) }),
  "providers.list": v.optional(v.object({}), {}),
  "providers.login.begin": v.object({
    provider: AccountProviderSchema,
    /** Default: import for spotify-web and ytmusic, oauth for spotify-api. */
    method: v.optional(LoginMethodSchema),
    browser: v.optional(BrowserNameSchema),
    /** Browser profile name or path (import). */
    profile: v.optional(v.pipe(v.string(), v.minLength(1))),
    /** The cookie value or `Cookie:` header for `paste`; never accepted as a CLI argument (PLAN §6.6). */
    secret: v.optional(v.pipe(v.string(), v.minLength(1))),
    env: v.optional(clientEnv, {}),
  }),
  /** Waits up to `waitMs` for the login to leave `pending`. */
  "providers.login.poll": v.object({
    loginId,
    waitMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(60_000)), 0),
  }),
  /** OAuth: the redirected URL pasted by the user when the browser can't reach the loopback server (SSH). */
  "providers.login.complete": v.object({ loginId, url: v.pipe(v.string(), v.url()) }),
  "providers.login.cancel": v.object({ loginId }),
  "providers.logout": v.object({ provider: AccountProviderSchema }),
  "playlists.list": v.optional(v.object({ service: v.optional(AccountServiceSchema) }), {}),
  /** A page of an account playlist (`id`) or of a linked group's deduped union (`groupId`). */
  "playlists.get": v.pipe(
    v.object({
      id: v.optional(id),
      groupId: v.optional(id),
      offset: v.optional(index, 0),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500)), 100),
    }),
    v.check(
      (p) => (p.id === undefined) !== (p.groupId === undefined),
      "give exactly one of id or groupId",
    ),
  ),
  /**
   * Pull playlists and likes from the logged-in accounts, then sync linked groups (PLAN §7.3, §7.4). `dryRun` pulls
   * and plans without writing. `groupId` limits the group step to one group; `confirm` approves its first mirror run.
   */
  "playlists.sync": v.optional(
    v.object({
      services: v.optional(v.array(AccountServiceSchema)),
      groupId: v.optional(id),
      dryRun: v.optional(v.boolean()),
      confirm: v.optional(v.boolean()),
    }),
    {},
  ),
  /**
   * Link playlists of different services into a group (one per service). `primary` is the service whose order wins
   * (mirror) or that is copied (push); default: the first in providers.metadata. Nothing is written: a mirror/push
   * group returns its first plan, applied by playlists.sync with `confirm`.
   */
  "playlists.link": v.object({
    ids: v.pipe(v.array(id), v.minLength(2)),
    mode: GroupModeSchema,
    primary: v.optional(AccountServiceSchema),
    name: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
  "playlists.unlink": v.object({ groupId: id }),
  /** Pairs of unlinked playlists on different services whose names match (case-insensitive). */
  "playlists.suggest": v.optional(v.object({}), {}),
  "playlists.create": v.object({
    name: v.pipe(v.string(), v.minLength(1)),
    service: AccountServiceSchema,
    description: v.optional(v.string()),
  }),
  /**
   * Like/unlike on every service in likes.write_to (PLAN §7.2). Exactly one of: `trackIds`, a `target` (a search hit
   * or ref; provider items are imported), or `current` (the playing track).
   */
  "library.like": v.pipe(
    v.object({
      trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
      /** One track only: a target that expands to many (a playlist, all likes) would like or unlike them all. */
      target: v.optional(trackTarget),
      current: v.optional(v.literal(true)),
      on: v.boolean(),
    }),
    v.check(
      (p) => [p.trackIds, p.target, p.current].filter((x) => x !== undefined).length === 1,
      "give exactly one of trackIds, target or current",
    ),
  ),
  "sync.issues": v.optional(v.object({}), {}),
  "sync.resolve": v.object({
    issueId: id,
    action: IssueActionSchema,
    /** For `link`: the target service's id of the right track. */
    externalId: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
  /** Revert the writes of the last sync/like run (PLAN §7.3 `wv sync undo`). */
  "sync.undo": v.optional(v.object({}), {}),
  /** Pin a canonical track to a service item (manual link, never changed automatically). */
  "match.pin": v.object({
    trackId: id,
    service: AccountServiceSchema,
    externalId: v.pipe(v.string(), v.minLength(1)),
  }),
  /** Merge two canonical tracks that are the same song (`wv link A B`): `drop`'s links, likes and rows move to `keep`. */
  "match.merge": v.pipe(
    v.object({ keep: id, drop: id }),
    v.check((p) => p.keep !== p.drop, "keep and drop are the same track"),
  ),
  /**
   * Queue downloads (PLAN §9.4, §16 `wv download`): exactly one of `trackIds`, `target` (a track, album, artist,
   * playlist, group or the liked union) or `current`. Tracks that already have a local file or an active job are skipped.
   */
  "downloads.enqueue": v.pipe(
    v.object({
      trackIds: v.optional(v.pipe(v.array(id), v.minLength(1))),
      target: v.optional(target),
      current: v.optional(v.literal(true)),
      /** Defaults to `library.format`. */
      format: v.optional(DownloadFormatSchema),
    }),
    v.check(
      (p) => [p.trackIds, p.target, p.current].filter((x) => x !== undefined).length === 1,
      "give exactly one of trackIds, target or current",
    ),
  ),
  /** Jobs, newest first. Without `status`: every queued, running and failed job plus the 20 latest finished ones. */
  "downloads.list": v.optional(
    v.object({
      status: v.optional(v.pipe(v.array(DownloadStatusSchema), v.minLength(1))),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
    }),
    {},
  ),
  /** Cancel queued or running jobs: the given ids, or every active one. */
  "downloads.cancel": v.pipe(
    v.object({
      ids: v.optional(v.pipe(v.array(id), v.minLength(1))),
      all: v.optional(v.literal(true)),
    }),
    v.check((p) => (p.ids === undefined) !== (p.all === undefined), "give ids or all"),
  ),
  /** Queue failed or canceled jobs again: the given ids, or every failed one. */
  "downloads.retry": v.pipe(
    v.object({
      ids: v.optional(v.pipe(v.array(id), v.minLength(1))),
      failed: v.optional(v.literal(true)),
    }),
    v.check((p) => (p.ids === undefined) !== (p.failed === undefined), "give ids or failed"),
  ),
  /** Detach a service's links from a canonical track into a new one (`wv unlink`). */
  "match.split": v.object({ trackId: id, service: AccountServiceSchema }),
} as const;

export type Method = keyof typeof ParamSchemas;
export type Params<M extends Method> = v.InferInput<(typeof ParamSchemas)[M]>;
export type ParsedParams<M extends Method> = v.InferOutput<(typeof ParamSchemas)[M]>;
export type Topic = v.InferOutput<typeof TopicSchema>;
export type HitKind = v.InferOutput<typeof HitKindSchema>;
export type SearchSource = v.InferOutput<typeof SearchSourceSchema>;
export type AccountServiceName = v.InferOutput<typeof AccountServiceSchema>;
export type AccountProviderName = v.InferOutput<typeof AccountProviderSchema>;
export type LoginMethod = v.InferOutput<typeof LoginMethodSchema>;
export type BrowserName = v.InferOutput<typeof BrowserNameSchema>;
export type GroupMode = v.InferOutput<typeof GroupModeSchema>;
export type IssueAction = v.InferOutput<typeof IssueActionSchema>;

export function isMethod(m: string): m is Method {
  return Object.hasOwn(ParamSchemas, m);
}
