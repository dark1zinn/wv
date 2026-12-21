import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Every filesystem location wv touches (PLAN §13). Resolve once and pass around; never hard-code paths. */
export interface Paths {
  home: string;
  configDir: string;
  configFile: string;
  themesDir: string;
  keymapsDir: string;
  dataDir: string;
  db: string;
  binDir: string;
  manifestsDir: string;
  secretsFile: string;
  cacheDir: string;
  artDir: string;
  partialDir: string;
  stateDir: string;
  logFile: string;
  runtimeDir: string;
  socket: string;
  mpvSocket: string;
  lockFile: string;
}

export interface PathsEnv {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
}

/** Use an env var only when it holds an absolute path (XDG spec: relative values are invalid and ignored). */
function xdg(env: Record<string, string | undefined>, key: string, fallback: string): string {
  const v = env[key];
  return v && v.startsWith("/") ? v : fallback;
}

export function resolvePaths(opts: PathsEnv = {}): Paths {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? env.HOME ?? homedir();
  const uid = opts.uid ?? process.getuid?.() ?? 0;

  const mac = platform === "darwin";
  const lib = join(home, "Library");
  const configBase = xdg(
    env,
    "XDG_CONFIG_HOME",
    mac ? join(lib, "Application Support") : join(home, ".config"),
  );
  const dataBase = xdg(
    env,
    "XDG_DATA_HOME",
    mac ? join(lib, "Application Support") : join(home, ".local", "share"),
  );
  const cacheBase = xdg(env, "XDG_CACHE_HOME", mac ? join(lib, "Caches") : join(home, ".cache"));
  const stateBase = xdg(
    env,
    "XDG_STATE_HOME",
    mac ? join(lib, "Logs") : join(home, ".local", "state"),
  );
  const runtimeBase = env.XDG_RUNTIME_DIR?.startsWith("/") ? env.XDG_RUNTIME_DIR : undefined;

  // On macOS config and data share "Application Support/wv"; config lives in a subfolder there to avoid clashes.
  const configDir =
    mac && !env.XDG_CONFIG_HOME ? join(configBase, "wv", "config") : join(configBase, "wv");
  const dataDir = join(dataBase, "wv");
  const cacheDir = join(cacheBase, "wv");
  const stateDir = join(stateBase, "wv");
  const runtimeDir = runtimeBase
    ? join(runtimeBase, "wv")
    : join(env.TMPDIR?.startsWith("/") ? env.TMPDIR : tmpdir(), `wv-${uid}`);

  return {
    home,
    configDir,
    configFile: join(configDir, "config.toml"),
    themesDir: join(configDir, "themes"),
    keymapsDir: join(configDir, "keymaps"),
    dataDir,
    db: join(dataDir, "wv.db"),
    binDir: join(dataDir, "bin"),
    manifestsDir: join(dataDir, "manifests"),
    secretsFile: join(dataDir, "secrets.json"),
    cacheDir,
    artDir: join(cacheDir, "art"),
    partialDir: join(cacheDir, "partial"),
    stateDir,
    logFile: join(stateDir, "wvd.log"),
    runtimeDir,
    socket: join(runtimeDir, "wvd.sock"),
    mpvSocket: join(runtimeDir, "mpv.sock"),
    lockFile: join(runtimeDir, "wvd.lock"),
  };
}

/** Expand a leading `~` or `~/` against `home`. Other paths are returned unchanged. */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}
