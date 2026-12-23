import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type LoadedConfig, loadConfig } from "../core/config/load.ts";
import { createLogger, type Logger, type LogSink, rotatingFileSink } from "../core/log.ts";
import { expandHome, type Paths } from "../core/paths.ts";
import { openSecrets, type SecretStore } from "../core/secrets.ts";
import { parseDuration } from "../core/time.ts";
import { selfArgv } from "../core/self.ts";
import { isNewer, PROTOCOL, VERSION } from "../core/version.ts";
import { openDb } from "../db/index.ts";
import { mergeTracks, pinLink, splitTrack } from "../db/repo/canonical.ts";
import { getIssue, listGroups, resolveIssue } from "../db/repo/groups.ts";
import { getTracks, libraryStats } from "../db/repo/library.ts";
import { pruneCachedStreams } from "../db/repo/links.ts";
import { listPlaylists } from "../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import {
  CAPABILITIES,
  type NetworkView,
  type Notifications,
  type ScanResultView,
} from "../ipc/protocol.ts";
import { openManifestStore } from "../providers/spotify-web/manifest-store.ts";
import { detectTool, systemToolEnv } from "../tools/binaries.ts";
import { detectDistro, installHint, readOsRelease } from "../tools/install-hints.ts";
import { findLibrespot, LIBRESPOT_HOOK, librespotDirs } from "../tools/librespot.ts";
import { systemManagedDeps } from "../tools/managed.ts";
import { groupPage, playlistPage, playlists, playlistView } from "./accounts.ts";
import { ArtService } from "./art.ts";
import { realAuthDeps } from "./auth/deps.ts";
import { AuthManager } from "./auth/manager.ts";
import { Catalog } from "./catalog.ts";
import { ConfigService } from "./config.ts";
import { createLibrespotEngine, LibrespotProcess } from "./engine/librespot.ts";
import { MpvEngine } from "./engine/mpv.ts";
import { SpotifyPlaybackError } from "./engine/spotify.ts";
import { SpotifyConnectEngine } from "./engine/spotify-connect.ts";
import { EngineSwitch } from "./engine/switch.ts";
import { SpotifySourceService } from "./spotify-source.ts";
import { libraryAlbums, libraryArtists, libraryTracks, uiGet, uiSet } from "./browse.ts";
import { Integrations, LISTENBRAINZ_TOKEN_KEY } from "./integrations/index.ts";
import { Library } from "./library.ts";
import { LyricsService } from "./lyrics.ts";
import { matchCandidates } from "./match.ts";
import { NetworkMonitor } from "./network.ts";
import { YoutubeHealth } from "./youtube-health.ts";
import { Player } from "./player.ts";
import { DownloadService, WorkerDownloadRunner } from "./downloads.ts";
import { Resolver } from "./resolve.ts";
import { search } from "./search.ts";
import { type Handlers, RpcServer } from "./server.ts";
import { StreamService } from "./streams.ts";
import {
  issues,
  issueView,
  linkPlaylists,
  requireIssue,
  suggestLinks,
  unlinkGroup,
} from "./sync/admin.ts";
import { GroupSync } from "./sync/groups.ts";
import { LinkResolver } from "./sync/links.ts";
import { LibraryPuller } from "./sync/pull.ts";
import { SyncService } from "./sync/service.ts";
import { YtMusicService } from "./ytmusic.ts";

/** Managed tools are checked for updates this long after start, then daily (the check itself is weekly). */
const TOOL_UPDATE_DELAY_MS = 60_000;
const TOOL_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The first library pull waits for the daemon to settle (PLAN §7.4: delayed 30 s). */
const SYNC_DELAY_MS = 30_000;

/** `wv daemon`: the long-running process that owns all state (PLAN §3, D1). */

export interface DaemonOptions {
  paths: Paths;
  /** Also log to stderr (`wv daemon --foreground`). */
  foreground: boolean;
}

/** The runtime dir holds the socket: it must be ours and private (PLAN §22). */
function ensureRuntimeDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid)
    throw new Error(`${dir} is owned by uid ${st.uid}, not ${uid}`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

async function socketAlive(path: string): Promise<boolean> {
  try {
    const s = await Bun.connect({ unix: path, socket: { data() {} } });
    s.end();
    return true;
  } catch {
    return false;
  }
}

async function dependencyError(name: "mpv" | "ffmpeg", why: string): Promise<RpcError> {
  const hint = installHint(name, detectDistro(await readOsRelease()));
  return new RpcError(RpcCode.DEPENDENCY_MISSING, `${name} not found; ${why}`, {
    name,
    hint,
  });
}

export async function runDaemon(opts: DaemonOptions): Promise<number> {
  const { paths } = opts;
  const sinks: LogSink[] = [rotatingFileSink(paths.logFile)];
  if (opts.foreground) sinks.push({ write: (l) => void process.stderr.write(l) });
  const log: Logger = createLogger({
    level: process.env.WV_LOG_LEVEL === "debug" ? "debug" : "info",
    sinks,
  });

  try {
    ensureRuntimeDir(paths.runtimeDir);
  } catch (e) {
    log.error("insecure runtime dir", { error: e });
    return 1;
  }
  if (await socketAlive(paths.socket)) {
    log.error("another daemon is already running", { socket: paths.socket });
    return 1;
  }
  try {
    unlinkSync(paths.socket);
  } catch {
    // No stale socket.
  }

  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig(paths.configFile);
  } catch (e) {
    log.error("invalid config; fix it with `wv config edit`", { error: e });
    return 1;
  }
  const { config } = loaded;
  for (const w of loaded.warnings) log.warn("config warning", { key: w.key, message: w.message });

  let db: Database;
  try {
    db = openDb(paths.db, { log, check: true });
  } catch (e) {
    log.error("can't open the database", { error: e });
    return 1;
  }
  let secrets: SecretStore;
  try {
    secrets = await openSecrets({
      file: paths.secretsFile,
      log: log.child({ mod: "secrets" }),
    });
  } catch (e) {
    log.error("can't open the secret store", { error: e });
    db.close();
    return 1;
  }

  const root = expandHome(config.library.root, paths.home);
  const ffprobe = Bun.which("ffprobe");
  const library = ffprobe
    ? new Library({
        dbFile: paths.db,
        root,
        ffprobePath: ffprobe,
        log: log.child({ mod: "library" }),
      })
    : null;
  let scanning = false;
  let toolUpdates: ReturnType<typeof setTimeout> | undefined;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;

  pruneCachedStreams(db, Date.now());
  const ytmusic = config.providers.ytmusic.enabled
    ? new YtMusicService({ log: log.child({ mod: "ytmusic" }) })
    : null;
  const network = new NetworkMonitor({
    log: log.child({ mod: "network" }),
    emit: () => publish("network.changed", networkView()),
  });
  const youtube = new YoutubeHealth({
    log: log.child({ mod: "yt-dlp" }),
    onChange: (failing) => {
      publish("network.changed", networkView());
      if (failing)
        publish("toast", {
          level: "error",
          text: "Songs from YouTube keep failing to load. Updating yt-dlp usually helps: wv update-tools",
        });
    },
  });
  const networkView = (): NetworkView => ({
    ...network.status(),
    ...(youtube.failing ? { youtubeFailing: true as const } : {}),
  });
  const streams = ytmusic
    ? new StreamService({
        db,
        log: log.child({ mod: "yt-dlp" }),
        network,
        health: youtube,
        ytdlp: config.ytdlp,
        toolEnv: systemToolEnv(paths.binDir),
        managed: systemManagedDeps(paths.binDir),
        selfPath: process.execPath,
        cacheDir: join(paths.cacheDir, "yt-dlp"),
        runtimeDir: paths.runtimeDir,
        // Declared below; rotations only happen once a logged-in resolve runs.
        onCookiesRotated: (cookies) => void auth.cookiesRotated("ytmusic", cookies),
        onSignedOut: () =>
          auth.authFailed("ytmusic", new Error("YouTube signed the stored login out")),
      })
    : null;
  const librespotLog = log.child({ mod: "librespot" });
  const librespot = new LibrespotProcess({
    binary: () => findLibrespot(systemToolEnv(paths.binDir)),
    ...librespotDirs(paths),
    runtimeDir: paths.runtimeDir,
    hook: [...selfArgv(), LIBRESPOT_HOOK],
    socket: paths.socket,
    log: librespotLog,
  });
  const spotifySource = new SpotifySourceService({
    config: config.sources.spotify,
    // Declared below; first asked when a track is resolved.
    api: () => auth.spotifyPlayer(),
    librespot,
    log: log.child({ mod: "spotify-source" }),
  });
  const resolver = new Resolver({
    db,
    log: log.child({ mod: "resolve" }),
    network,
    sources: () => config.sources.order,
    ytmusic,
    streams,
    spotify: spotifySource,
    onSpotifyDown: (message) =>
      publish("toast", { level: "warn", text: `Spotify can't play: ${message}` }),
  });
  const catalog = new Catalog({
    db,
    log: log.child({ mod: "catalog" }),
    ytmusic,
  });
  const toolEnv = systemToolEnv(paths.binDir);
  const downloads = new DownloadService({
    db,
    network,
    log: log.child({ mod: "downloads" }),
    config,
    libraryRoot: root,
    partialDir: paths.partialDir,
    artDir: paths.artDir,
    ytdlpCacheDir: join(paths.cacheDir, "yt-dlp"),
    resolver,
    tools: async () => {
      if (!streams)
        throw new RpcError(
          RpcCode.UNSUPPORTED,
          "downloads come from YouTube Music, which is disabled (providers.ytmusic)",
        );
      const ffmpeg = await detectTool("ffmpeg", toolEnv);
      if (!ffmpeg.path || ffmpeg.error)
        throw new RpcError(RpcCode.DEPENDENCY_MISSING, "ffmpeg not found; needed for downloads", {
          name: "ffmpeg",
          hint: "wv doctor",
        });
      return { ytdlp: await streams.binary(), ffmpeg: ffmpeg.path, ffprobe };
    },
    runner: new WorkerDownloadRunner({ log: log.child({ mod: "downloads" }) }),
    emit: (topic, params) => publish(topic, params),
  });

  const art = new ArtService({
    db,
    log: log.child({ mod: "art" }),
    artDir: paths.artDir,
    ffmpeg: async () => {
      const t = await detectTool("ffmpeg", toolEnv);
      return t.path && !t.error ? t.path : null;
    },
  });

  const puller = new LibraryPuller({
    db,
    log: log.child({ mod: "sync" }),
    importTrack: (t) => catalog.importTrack(t),
    emit: (topic, params) => server.broadcast(topic, params),
    onAuthError: (p, e) => auth.authFailed(p.id, e),
  });
  const links = new LinkResolver({
    db,
    log: log.child({ mod: "links" }),
    // Merges only happen while syncing, after the player below exists.
    onMerge: (keep, drop) => player.retargetTrack(drop, keep),
  });
  const groupSync = new GroupSync({
    db,
    log: log.child({ mod: "groups" }),
    links,
    provider: (service) => auth.active(service),
    refresh: (p, row) => puller.refreshPlaylist(p, row),
    confirmFirstRun: config.sync.mirror_confirm_first_run,
  });
  const sync = new SyncService({
    db,
    log: log.child({ mod: "sync" }),
    config,
    puller,
    groups: groupSync,
    links,
    providers: (services) => auth.activeAll(services),
    provider: (service) => auth.active(service),
    emit: (topic, params) => server.broadcast(topic, params),
  });
  const auth = new AuthManager({
    db,
    log: log.child({ mod: "auth" }),
    config,
    secrets,
    ytmusic,
    streams,
    deps: realAuthDeps({
      config,
      paths,
      log,
      manifests: openManifestStore({
        cacheDir: paths.manifestsDir,
        log: log.child({ mod: "manifest" }),
      }),
      ytdlpPath: async () => {
        if (streams) return (await streams.binary()).bin;
        const t = await detectTool("yt-dlp", systemToolEnv(paths.binDir));
        if (!t.path)
          throw new RpcError(
            RpcCode.DEPENDENCY_MISSING,
            "yt-dlp not found; needed to import browser cookies",
            {
              name: "yt-dlp",
              hint: "wv doctor --fix",
            },
          );
        return t.path;
      },
    }),
    emit: (topic, view) => server.broadcast(topic, view),
    onLogin: (service) => {
      if (service === "spotify")
        void spotifyChanged().catch((e) =>
          log.warn("switching to the new Spotify login failed", { error: e }),
        );
      void sync
        .run({ services: [service] })
        .then(() => downloads.enqueueLiked())
        .catch((e) => log.warn("library pull after login failed", { error: e }));
    },
    syncedAt: (service) => puller.syncedAt(service),
  });
  await auth.init();

  // Kept so `config.set` can push audio settings to a running mpv.
  let mpv: MpvEngine | null = null;
  const engines = new EngineSwitch({
    log: log.child({ mod: "engine" }),
    mpv: () => {
      const mpvPath = Bun.which("mpv");
      if (!mpvPath)
        throw new RpcError(RpcCode.DEPENDENCY_MISSING, "mpv not found; needed for playback", {
          name: "mpv",
        });
      mpv = new MpvEngine({
        mpvPath,
        socketPath: paths.mpvSocket,
        log: log.child({ mod: "mpv" }),
        normalize: config.playback.normalize,
        gapless: config.playback.gapless,
        eq: config.playback.eq,
        // Debugging/testing aid, e.g. WV_MPV_ARGS="--ao=null" on a machine without an audio device.
        extraArgs: process.env.WV_MPV_ARGS?.split(/\s+/).filter(Boolean) ?? [],
      });
      return mpv;
    },
    spotify: () => {
      const api = auth.spotifyPlayer();
      if (!api) throw new SpotifyPlaybackError("auth", "not logged in to spotify-api");
      const opts = {
        api,
        log: log.child({ mod: "spotify" }),
        watching: () => server.hasSubscriber("player.position"),
      };
      return config.sources.spotify.engine === "librespot"
        ? createLibrespotEngine({ ...opts, process: librespot })
        : new SpotifyConnectEngine({ ...opts, deviceVolume: true });
    },
  });
  const player = new Player({
    db,
    network,
    log: log.child({ mod: "player" }),
    playback: config.playback,
    resolver,
    catalog,
    autoplay: ytmusic && {
      enabled: () => config.playback.autoplay,
      radio: ytmusic,
      // The track's YouTube Music link, else a fresh confident match; local-only tracks without one throw.
      videoFor: async (trackId) => (await resolver.videoCandidates(trackId))[0]?.videoId ?? null,
      importTrack: (t) => catalog.importTrack(t),
    },
    engineFactory: () => engines,
    emit: (topic, params) => publish(topic, params),
  });
  player.restore();
  /** The Spotify settings, the source order or the Spotify login changed: a fresh start for the source. */
  async function spotifyChanged() {
    spotifySource.reset();
    resolver.resetSpotify();
    await engines.resetSpotify();
    const { enabled, engine } = config.sources.spotify;
    if (!enabled || engine !== "librespot") await librespot.stop();
    await player.sourcesChanged();
  }

  const integrations = new Integrations({
    db,
    log,
    config,
    secrets,
    player,
    art,
    emit: (topic, view) => server.broadcast(topic, view),
    setConfig: (key, value) => configService.set(key, value),
  });
  /** To the clients and to what shows playback outside wv. */
  function publish<T extends keyof Notifications>(topic: T, params: Notifications[T]) {
    server.broadcast(topic, params);
    integrations.notify(topic, params);
  }

  const configService = new ConfigService({
    file: paths.configFile,
    config,
    log: log.child({ mod: "config" }),
    emit: (topic, params) => server.broadcast(topic, params),
    // Live keys not read at their point of use (src/daemon/config.ts LIVE_KEYS).
    onApply: async (key) => {
      if (key === "playback.autoplay") player.refreshAutoplay();
      else if (key === "sync.interval") rescheduleSync();
      else if (key === "library.auto_download_liked") downloads.enqueueLiked();
      else if (/^playback\.(normalize|gapless|eq\.)/.test(key))
        await mpv?.configure(config.playback);
      else if (key.startsWith("sources.")) await spotifyChanged();
      else await integrations.configChanged(key);
    },
  });

  const lyrics = new LyricsService({
    db,
    log: log.child({ mod: "lyrics" }),
    ...(ytmusic ? { ytmusicLyrics: (videoId) => ytmusic.lyrics(videoId) } : {}),
  });

  const { promise: exited, resolve: exit } = Promise.withResolvers<number>();
  let shuttingDown: Promise<void> | null = null;
  const shutdown = (reason: string) => {
    // Every step runs and the exit code always settles, so a failing step can't leave a half-closed daemon.
    shuttingDown ??= (async () => {
      log.info("shutting down", { reason });
      let code = 0;
      const step = async (name: string, fn: () => unknown) => {
        try {
          await fn();
        } catch (e) {
          code = 1;
          log.error(`${name} failed during shutdown`, { error: e });
        }
      };
      clearTimeout(toolUpdates);
      clearInterval(toolUpdates);
      clearTimeout(syncTimer);
      clearInterval(syncTimer);
      // First: stopping the player below would otherwise be announced as a change.
      await step("integrations", () => integrations.close());
      await step("network", () => network.close());
      await step("auth", () => auth.close());
      await step("downloads", () => downloads.close());
      await step("player", () => player.shutdown());
      await step("librespot", () => librespot.stop());
      await step("library", () => library?.close());
      await step("ytmusic", () => ytmusic?.close());
      await step("streams", () => streams?.close());
      await step("server", () => server.close());
      await step("database", () => db.close());
      exit(code);
    })();
    return shuttingDown;
  };

  const scan = async (full: boolean): Promise<ScanResultView> => {
    if (!library) throw await dependencyError("ffmpeg", "ffprobe is needed to scan the library");
    scanning = true;
    try {
      const r = await library.scan({ full });
      if (r.added + r.updated + r.removed > 0) {
        server.broadcast("library.changed", {
          kind: "scan",
          added: r.added,
          updated: r.updated,
          removed: r.removed,
        });
      }
      return r;
    } finally {
      scanning = false;
    }
  };

  const handlers: Handlers = {
    "system.hello": (p) => {
      // After an update the old daemon would keep running its old code. A release that still speaks this protocol can
      // wait until nothing plays; librespot's event hook ("ext") can't start a daemon.
      const updated = p.client !== "ext" && isNewer(p.version, VERSION);
      const restarting =
        p.protocol > PROTOCOL || (updated && player.snapshot().status !== "playing");
      if (restarting) {
        log.info("newer client connected; restarting into it", {
          client: p.version,
          protocol: p.protocol,
        });
        setTimeout(() => void shutdown("update"), 50);
      }
      return {
        daemonVersion: VERSION,
        protocol: PROTOCOL,
        pid: process.pid,
        capabilities: [...CAPABILITIES],
        ...(restarting ? { restarting } : {}),
      };
    },
    "system.shutdown": () => {
      setTimeout(() => void shutdown("requested"), 20);
      return { ok: true };
    },
    "events.subscribe": (p, conn) => {
      for (const t of p.topics) conn.topics.add(t);
      return { topics: [...conn.topics] };
    },
    "player.state": () => player.snapshot(),
    "player.play": (p) => player.play(p),
    "player.pause": () => player.pause(),
    "player.toggle": () => player.toggle(),
    "player.stop": () => player.stop(),
    "player.next": () => player.next(),
    "player.prev": () => player.prev(),
    "player.seek": (p) => player.seek(p),
    "player.volume": (p) => player.volume(p),
    "player.mute": (p) => player.mute(p),
    "player.shuffle": (p) => player.shuffle(p),
    "player.repeat": (p) => player.repeat(p),
    "queue.list": () => player.queueView(),
    "queue.add": (p) => player.queueAdd(p),
    "queue.remove": (p) => player.queueRemove(p),
    "queue.move": (p) => player.queueMove(p),
    "queue.clear": () => player.queueClear(),
    "queue.undo": () => player.queueUndo(false),
    "queue.redo": () => player.queueUndo(true),
    "library.search": async (p) => ({
      hits: await search({ db, log: log.child({ mod: "search" }), ytmusic }, p),
    }),
    "library.scan": (p) => scan(p.full ?? false),
    "library.stats": () => ({ ...libraryStats(db), root, scanning }),
    "library.tracks": (p) => libraryTracks(db, p),
    "library.albums": (p) => libraryAlbums(db, p),
    "library.artists": (p) => libraryArtists(db, p),
    "art.get": (p) => art.get(p),
    "lyrics.get": (p) => lyrics.get(p.trackId),
    "lyrics.offset": (p) => lyrics.setOffset(p.trackId, p.ms),
    "ui.get": (p) => uiGet(db, p.keys),
    "ui.set": (p) => uiSet(db, p.key, p.value),
    "providers.list": () => ({ providers: auth.list() }),
    "providers.login.begin": (p) => auth.begin(p),
    "providers.login.poll": (p) => auth.poll(p.loginId, p.waitMs),
    "providers.login.complete": (p) => auth.complete(p.loginId, p.url),
    "providers.login.cancel": (p) => auth.cancel(p.loginId),
    "providers.logout": (p) => auth.logout(p.provider),
    "playlists.list": (p) => ({
      ...playlists(db, p.service),
      groups: listGroups(db).map((g) => groupSync.view(g)),
    }),
    "playlists.get": (p) =>
      p.groupId !== undefined
        ? groupPage(db, p.groupId, p.offset, p.limit)
        : playlistPage(db, p.id!, p.offset, p.limit),
    "playlists.sync": (p) => sync.run(p),
    "playlists.link": (p) => linkPlaylists(db, config, groupSync, p),
    "playlists.unlink": (p) => unlinkGroup(db, p.groupId),
    "playlists.suggest": () => suggestLinks(db),
    "playlists.create": async (p) => {
      const provider = auth.creator(p.service);
      if (!provider?.createPlaylist)
        throw new RpcError(
          RpcCode.UNSUPPORTED,
          `no logged-in ${p.service} provider can create playlists`,
        );
      const externalId = await provider.createPlaylist(
        p.name,
        p.description ? { description: p.description } : {},
      );
      await sync.run({ services: [p.service] });
      const row = listPlaylists(db, p.service).find((r) => r.externalId === externalId);
      if (!row)
        throw new RpcError(
          RpcCode.PROVIDER_ERROR,
          `created "${p.name}" but can't see it in the library yet`,
        );
      return playlistView(row);
    },
    "library.like": async (p) => {
      let ids: number[];
      if (p.trackIds) ids = p.trackIds;
      else if (p.target) ids = await catalog.expand(p.target);
      else {
        const current = player.snapshot().track?.id;
        if (current === undefined) throw new RpcError(RpcCode.NOT_FOUND, "nothing is playing");
        ids = [current];
      }
      return sync.like(ids, p.on);
    },
    "sync.issues": () => issues(db),
    "sync.resolve": (p) => {
      const issue = requireIssue(db, p.issueId);
      if (p.action === "link") {
        if (!p.externalId)
          throw new RpcError(RpcCode.INVALID_PARAMS, "link needs the service's track id");
        if (issue.trackId === null || issue.service === null)
          throw new RpcError(
            RpcCode.INVALID_PARAMS,
            "this issue isn't about one track on one service",
          );
        pinLink(db, issue.trackId, issue.service, p.externalId, Date.now());
      }
      resolveIssue(db, issue.id, p.action, Date.now());
      return issueView(db, getIssue(db, issue.id) ?? { ...issue, resolvedAt: Date.now() });
    },
    "sync.undo": () => sync.undo(),
    "match.pin": (p) => {
      if (getTracks(db, [p.trackId]).length === 0)
        throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${p.trackId}`);
      pinLink(db, p.trackId, p.service, p.externalId, Date.now());
      return { trackId: p.trackId };
    },
    "match.merge": (p) => {
      if (getTracks(db, [p.keep, p.drop]).length !== 2)
        throw new RpcError(RpcCode.NOT_FOUND, "both tracks must exist");
      mergeTracks(db, p.keep, p.drop);
      player.retargetTrack(p.drop, p.keep);
      return { trackId: p.keep };
    },
    "match.candidates": (p) => matchCandidates(db, resolver, p.trackId, p.refresh ?? false),
    "match.preview": async (p) => {
      await player.preview(p.videoId, p.seconds);
      return { ok: true };
    },
    "match.split": (p) => {
      const fresh = splitTrack(db, p.trackId, p.service, Date.now());
      if (fresh === null)
        throw new RpcError(
          RpcCode.NOT_FOUND,
          `track ${p.trackId} has no ${p.service} link to split off`,
        );
      return { trackId: fresh };
    },
    "downloads.enqueue": async (p) => {
      let ids: number[];
      if (p.trackIds) ids = p.trackIds;
      else if (p.target) ids = await catalog.expand(p.target);
      else {
        const current = player.snapshot().track?.id;
        if (current === undefined) throw new RpcError(RpcCode.NOT_FOUND, "nothing is playing");
        ids = [current];
      }
      return downloads.enqueue(ids, p.format);
    },
    "downloads.list": (p) => downloads.list(p),
    "downloads.cancel": (p) => downloads.cancel(p.ids ?? null),
    "downloads.retry": (p) => downloads.retry(p.ids ?? null),
    "config.get": () => configService.get(),
    "config.set": (p) =>
      p.key === LISTENBRAINZ_TOKEN_KEY
        ? integrations.setListenBrainzToken(p.value)
        : configService.set(p.key, p.value),
    "network.status": networkView,
    "ui.mode": ({ mode }) => {
      const open = server.hasSubscriber("ui.mode");
      if (open) server.broadcast("ui.mode", { mode });
      return { open };
    },
    "spotify.devices": () => spotifySource.view(),
    "librespot.event": (p) => {
      librespot.onEvent(p.event, p.vars);
      return { ok: true };
    },
    "discord.status": () => integrations.discord.status(),
    "discord.set": (p) => integrations.discord.set(p),
  };

  // Declared after the player and handlers that close over it; they only use it once it's listening.
  const server = new RpcServer(paths.socket, handlers, log.child({ mod: "ipc" }));
  try {
    server.listen();
  } catch (e) {
    log.error("can't listen on the socket", { socket: paths.socket, error: e });
    db.close();
    return 1;
  }
  network.start();
  player.startAutosave();
  integrations.start();
  art.start();
  void downloads.start().catch((e) => log.warn("starting downloads failed", { error: e }));
  log.info("daemon started", {
    version: VERSION,
    pid: process.pid,
    socket: paths.socket,
  });

  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown(sig));
  // A detached daemon must survive its terminal closing (PLAN §1); only a foreground one follows the terminal.
  process.on("SIGHUP", () => {
    if (opts.foreground) void shutdown("SIGHUP");
  });

  if (library) {
    // Let clients connect first; the initial scan is incremental and runs in a worker.
    setTimeout(() => {
      void scan(false).catch((e) => log.warn("initial scan failed", { error: e }));
      library.watch((r) => {
        if (r.added + r.updated + r.removed > 0) {
          server.broadcast("library.changed", {
            kind: "scan",
            added: r.added,
            updated: r.updated,
            removed: r.removed,
          });
        }
      });
    }, 1000);
  } else {
    log.warn("ffprobe not found; the local library won't be scanned");
  }

  // Check stored logins now (so `wv accounts` names the accounts), then pull account libraries after a delay and
  // every sync.interval (PLAN §7.4).
  void auth.verifyAll().catch((e) => log.warn("login check failed", { error: e }));
  let syncMissed = false;
  const syncTick = async () => {
    if (!network.online) {
      syncMissed = true;
      return;
    }
    await auth.verifyAll();
    const r = await sync.run();
    downloads.enqueueLiked();
    for (const s of r.services)
      if (!s.ok)
        log.warn("scheduled library pull failed", {
          service: s.service,
          error: s.error,
        });
    for (const g of r.groups)
      if (g.error)
        log.warn("scheduled group sync failed", {
          group: g.groupId,
          error: g.error,
        });
  };
  network.onChange((online) => {
    if (!online || !syncMissed) return;
    syncMissed = false;
    void syncTick().catch((e) => log.warn("library pull failed", { error: e }));
  });
  let syncRepeating = false;
  const repeatSync = () => {
    syncRepeating = true;
    syncTimer = setInterval(
      () => void syncTick().catch((e) => log.warn("library pull failed", { error: e })),
      parseDuration(config.sync.interval) ?? 30 * 60_000,
    );
  };
  // `config.set sync.interval`: the first pull still waits for its delay; after that the new interval applies.
  function rescheduleSync() {
    if (!syncRepeating) return;
    clearInterval(syncTimer);
    repeatSync();
  }
  syncTimer = setTimeout(() => {
    void syncTick().catch((e) => log.warn("library pull failed", { error: e }));
    repeatSync();
  }, SYNC_DELAY_MS);

  if (streams) {
    const check = () =>
      void streams.maybeUpdate().catch((e) => log.warn("tool update check failed", { error: e }));
    toolUpdates = setTimeout(() => {
      check();
      toolUpdates = setInterval(check, TOOL_UPDATE_INTERVAL_MS);
    }, TOOL_UPDATE_DELAY_MS);
  }

  if (config.playback.resume_on_start && player.snapshot().track) {
    void player.play({}).catch((e) => log.warn("resume on start failed", { error: e }));
  }

  // Runs until a signal or system.shutdown completes the shutdown.
  return exited;
}
