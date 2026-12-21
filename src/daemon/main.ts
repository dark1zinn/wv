import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { type LoadedConfig, loadConfig } from "../core/config/load.ts";
import { createLogger, type Logger, type LogSink, rotatingFileSink } from "../core/log.ts";
import { expandHome, type Paths } from "../core/paths.ts";
import { PROTOCOL, VERSION } from "../core/version.ts";
import { openDb } from "../db/index.ts";
import { libraryStats } from "../db/repo/library.ts";
import { pruneCachedStreams } from "../db/repo/links.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import { CAPABILITIES, type ScanResultView } from "../ipc/protocol.ts";
import { systemToolEnv } from "../tools/binaries.ts";
import { detectDistro, installHint, readOsRelease } from "../tools/install-hints.ts";
import { systemManagedDeps } from "../tools/managed.ts";
import { Catalog } from "./catalog.ts";
import { MpvEngine } from "./engine/mpv.ts";
import { Library } from "./library.ts";
import { Player } from "./player.ts";
import { Resolver } from "./resolve.ts";
import { search } from "./search.ts";
import { type Handlers, RpcServer } from "./server.ts";
import { StreamService } from "./streams.ts";
import { YtMusicService } from "./ytmusic.ts";

/** Managed tools are checked for updates this long after start, then daily (the check itself is weekly). */
const TOOL_UPDATE_DELAY_MS = 60_000;
const TOOL_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
  return new RpcError(RpcCode.DEPENDENCY_MISSING, `${name} not found; ${why}`, { name, hint });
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

  pruneCachedStreams(db, Date.now());
  const ytmusic = config.providers.ytmusic.enabled
    ? new YtMusicService({ log: log.child({ mod: "ytmusic" }) })
    : null;
  const streams = ytmusic
    ? new StreamService({
        db,
        log: log.child({ mod: "yt-dlp" }),
        ytdlp: config.ytdlp,
        toolEnv: systemToolEnv(paths.binDir),
        managed: systemManagedDeps(paths.binDir),
        selfPath: process.execPath,
        cacheDir: join(paths.cacheDir, "yt-dlp"),
        runtimeDir: paths.runtimeDir,
      })
    : null;
  const resolver = new Resolver({
    db,
    log: log.child({ mod: "resolve" }),
    sources: config.sources.order,
    ytmusic,
    streams,
  });
  const catalog = new Catalog({ db, log: log.child({ mod: "catalog" }), ytmusic });

  const player = new Player({
    db,
    log: log.child({ mod: "player" }),
    playback: config.playback,
    resolver,
    catalog,
    engineFactory: () => {
      const mpvPath = Bun.which("mpv");
      if (!mpvPath)
        throw new RpcError(RpcCode.DEPENDENCY_MISSING, "mpv not found; needed for playback", {
          name: "mpv",
        });
      return new MpvEngine({
        mpvPath,
        socketPath: paths.mpvSocket,
        log: log.child({ mod: "mpv" }),
        normalize: config.playback.normalize,
        gapless: config.playback.gapless,
        eq: config.playback.eq,
        // Debugging/testing aid, e.g. WV_MPV_ARGS="--ao=null" on a machine without an audio device.
        extraArgs: process.env.WV_MPV_ARGS?.split(/\s+/).filter(Boolean) ?? [],
      });
    },
    emit: (topic, params) => server.broadcast(topic, params),
  });
  player.restore();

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
      await step("player", () => player.shutdown());
      await step("library", () => library?.close());
      await step("ytmusic", () => ytmusic?.close());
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
      const restarting = p.protocol > PROTOCOL;
      if (restarting) {
        log.info("newer client connected; restarting into it", {
          client: p.version,
          protocol: p.protocol,
        });
        setTimeout(() => void shutdown("protocol upgrade"), 50);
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
  player.startAutosave();
  log.info("daemon started", { version: VERSION, pid: process.pid, socket: paths.socket });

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
