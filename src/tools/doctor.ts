import { Database } from "bun:sqlite";
import { type Stats, statSync } from "node:fs";
import { ConfigError, defaultConfig, loadConfig } from "../core/config/load.ts";
import type { Config } from "../core/config/schema.ts";
import { expandHome, type Paths } from "../core/paths.ts";
import type { SecretStore } from "../core/secrets.ts";
import { SCHEMA_VERSION } from "../db/index.ts";
import { detectImages, hasPlaceholders } from "../tui/images/detect.ts";
import {
  type TmuxRunner,
  tmuxHints,
  tmuxPassthrough,
  tmuxUpdateEnvironment,
} from "../tui/images/tmux.ts";
import type { QueryInput, QueryOutput } from "../tui/theme/detect.ts";
import { compareVersions, detectTool, type ToolEnv, type ToolInfo } from "./binaries.ts";
import { type Distro, installHint, type SystemPackage } from "./install-hints.ts";
import { MIN_NODE, resolveJsRuntime } from "./jsruntime.ts";
import {
  LIBRESPOT_LOGIN_HINT,
  librespotDirs,
  librespotTooOld,
  librespotUser,
  MIN_LIBRESPOT,
} from "./librespot.ts";
import type { ManagedName } from "./managed.ts";

/** `wv doctor` (PLAN §25 M0): environment checks, each with a concrete fix. */

export type CheckStatus = "ok" | "info" | "warn" | "error";

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  summary: string;
  fix?: string;
  /** Managed tool `wv doctor --fix` installs (or updates) to resolve this check. */
  fixWith?: ManagedName;
}

export interface DoctorReport {
  checks: Check[];
  /** True when no check is an error. */
  ok: boolean;
}

export interface DoctorDeps {
  paths: Paths;
  toolEnv: ToolEnv;
  distro: Distro;
  keyring: SecretStore;
  /** Path of the running wv executable (for the opt-in self JS runtime). */
  selfPath: string;
  uid: number;
  /** The terminal doctor runs in, for the image-support probe. */
  terminal: {
    env: Record<string, string | undefined>;
    stdin: QueryInput;
    stdout: QueryOutput;
    run: TmuxRunner;
  };
}

/** First yt-dlp release that ships yt-dlp-ejs (external JS runtimes for YouTube challenges). */
export const MIN_YTDLP = "2025.11.12";

const where = (t: ToolInfo) =>
  `${t.version ? `v${t.version}` : "unknown version"} (${t.path}${t.managed ? ", managed" : ""})`;

function requiredTool(
  t: ToolInfo,
  title: string,
  pkg: SystemPackage,
  distro: Distro,
  why: string,
): Check {
  if (!t.path)
    return {
      id: t.name,
      title,
      status: "error",
      summary: `not found; ${why}`,
      fix: installHint(pkg, distro),
    };
  if (t.error)
    return {
      id: t.name,
      title,
      status: "error",
      summary: `${t.path} doesn't run: ${t.error}`,
      fix: installHint(pkg, distro),
    };
  return { id: t.name, title, status: "ok", summary: where(t) };
}

async function configCheck(paths: Paths): Promise<{ check: Check; config: Config }> {
  const title = "config";
  try {
    const loaded = await loadConfig(paths.configFile);
    if (!loaded.exists) {
      return {
        config: loaded.config,
        check: { id: "config", title, status: "ok", summary: `defaults (no ${paths.configFile})` },
      };
    }
    if (loaded.warnings.length > 0) {
      return {
        config: loaded.config,
        check: {
          id: "config",
          title,
          status: "warn",
          summary: loaded.warnings.map((w) => `${w.key}: ${w.message}`).join("; "),
          fix: "remove or fix the keys: wv config edit",
        },
      };
    }
    return {
      config: loaded.config,
      check: { id: "config", title, status: "ok", summary: paths.configFile },
    };
  } catch (e) {
    const summary =
      e instanceof ConfigError
        ? e.issues.map((i) => `${i.key || "syntax"}: ${i.message}`).join("; ")
        : (e as Error).message;
    return {
      config: defaultConfig,
      check: {
        id: "config",
        title,
        status: "error",
        summary: `${paths.configFile}: ${summary}`,
        fix: "wv config edit (then wv config validate)",
      },
    };
  }
}

function ytdlpCheck(t: ToolInfo, distro: Distro): Check {
  const base = requiredTool(
    t,
    "yt-dlp",
    "yt-dlp",
    distro,
    "needed to stream and download from YouTube Music",
  );
  if (base.status === "error") {
    // A managed copy shadows PATH, so a broken one must be replaced or removed.
    const fix = t.managed
      ? `wv doctor --fix (reinstalls it), or remove ${t.path} to use a system yt-dlp`
      : `wv doctor --fix (installs the standalone build), or ${installHint("yt-dlp", distro)}`;
    return { ...base, fix, fixWith: "yt-dlp" };
  }
  if (!t.version || compareVersions(t.version, MIN_YTDLP) >= 0) return base;
  return {
    ...base,
    status: "warn",
    summary: `${where(t)} predates ${MIN_YTDLP}; it can't use an external JS runtime and misses formats`,
    fix: t.managed
      ? "wv update-tools"
      : `wv doctor --fix (installs the standalone build), or ${installHint("yt-dlp", distro)}`,
    fixWith: "yt-dlp",
  };
}

function jsRuntimeCheck(config: Config, node: ToolInfo, qjs: ToolInfo, deps: DoctorDeps): Check {
  const title = "js runtime (yt-dlp)";
  const rt = resolveJsRuntime({
    configured: config.ytdlp.js_runtime,
    allowSelfBun: config.ytdlp.allow_self_bun,
    node,
    qjs,
    selfPath: deps.selfPath,
  });
  if (rt.kind === "none") {
    const old =
      node.path && node.version ? `; node v${node.version} is older than ${MIN_NODE}` : "";
    return {
      id: "js-runtime",
      title,
      status: "error",
      summary: `none available${old}; YouTube challenges can't be solved (degraded formats)`,
      fix: `wv doctor --fix (installs quickjs-ng), or ${installHint("node", deps.distro)} (Node >= ${MIN_NODE})`,
      fixWith: "qjs",
    };
  }
  const label = `${rt.kind}${rt.version ? ` v${rt.version}` : ""} (${rt.path})`;
  if (rt.via === "config" && !deps.toolEnv.exists(rt.path)) {
    return {
      id: "js-runtime",
      title,
      status: "error",
      summary: `configured ${label} doesn't exist`,
      fix: "fix ytdlp.js_runtime: wv config edit",
    };
  }
  if (rt.via === "self") {
    return {
      id: "js-runtime",
      title,
      status: "warn",
      summary: `${label} via ytdlp.allow_self_bun; yt-dlp doesn't support this Bun version`,
      fix: `${installHint("node", deps.distro)} (Node >= ${MIN_NODE})`,
    };
  }
  return {
    id: "js-runtime",
    title,
    status: "ok",
    summary: `${label}${rt.via === "config" ? " from config" : ""}`,
  };
}

async function secretsCheck(keyring: SecretStore, file: string, distro: Distro): Promise<Check> {
  try {
    await keyring.get("__probe__");
    return { id: "secrets", title: "secrets", status: "ok", summary: "OS keyring" };
  } catch (e) {
    const message = (e as Error).message;
    // Bun dlopens libsecret; without the library it never reaches the Secret Service at all.
    const fix = /libsecret/i.test(message)
      ? distro === "nixos"
        ? "add libsecret to the environment (Nix: pkgs.libsecret on LD_LIBRARY_PATH)"
        : installHint("libsecret", distro)
      : "run a Secret Service provider (gnome-keyring, KeePassXC) on the session D-Bus";
    return {
      id: "secrets",
      title: "secrets",
      status: "warn",
      summary: `OS keyring unavailable (${message}); secrets go to ${file} (0600)`,
      fix,
    };
  }
}

function databaseCheck(paths: Paths): Check {
  const title = "database";
  let db: Database;
  try {
    statSync(paths.db);
  } catch {
    return { id: "database", title, status: "info", summary: `not created yet (${paths.db})` };
  }
  try {
    db = new Database(paths.db, { readonly: true });
  } catch (e) {
    return {
      id: "database",
      title,
      status: "error",
      summary: `can't open ${paths.db}: ${(e as Error).message}`,
    };
  }
  try {
    const version =
      db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    const check = db
      .query<{ quick_check: string }, []>("PRAGMA quick_check")
      .all()
      .map((r) => r.quick_check)
      .join("; ");
    if (check !== "ok") {
      return {
        id: "database",
        title,
        status: "error",
        summary: `quick_check failed: ${check}`,
        fix: "restart the daemon; it moves the corrupt file aside and rebuilds",
      };
    }
    if (version > SCHEMA_VERSION) {
      return {
        id: "database",
        title,
        status: "error",
        summary: `schema v${version} is newer than this wv (v${SCHEMA_VERSION})`,
        fix: "upgrade wv",
      };
    }
    const pending = version < SCHEMA_VERSION ? `, v${SCHEMA_VERSION} on next start` : "";
    return {
      id: "database",
      title,
      status: "ok",
      summary: `schema v${version}${pending} (${paths.db})`,
    };
  } catch (e) {
    return { id: "database", title, status: "error", summary: (e as Error).message };
  } finally {
    db.close();
  }
}

function runtimeDirCheck(paths: Paths, uid: number): Check {
  const title = "runtime dir";
  let st: Stats;
  try {
    st = statSync(paths.runtimeDir);
  } catch {
    return {
      id: "runtime-dir",
      title,
      status: "info",
      summary: `${paths.runtimeDir} (created on daemon start)`,
    };
  }
  if (st.uid !== uid) {
    return {
      id: "runtime-dir",
      title,
      status: "error",
      summary: `${paths.runtimeDir} is owned by uid ${st.uid}`,
      fix: `remove ${paths.runtimeDir}`,
    };
  }
  if ((st.mode & 0o077) !== 0) {
    return {
      id: "runtime-dir",
      title,
      status: "error",
      summary: `${paths.runtimeDir} is accessible by other users`,
      fix: `chmod 700 ${paths.runtimeDir}`,
    };
  }
  return { id: "runtime-dir", title, status: "ok", summary: paths.runtimeDir };
}

function libraryCheck(config: Config, paths: Paths): Check {
  const root = expandHome(config.library.root, paths.home);
  try {
    if (statSync(root).isDirectory())
      return { id: "library", title: "library", status: "ok", summary: root };
    return {
      id: "library",
      title: "library",
      status: "error",
      summary: `${root} is not a directory`,
      fix: "set library.root: wv config edit",
    };
  } catch {
    return {
      id: "library",
      title: "library",
      status: "info",
      summary: `${root} doesn't exist yet (created on first download)`,
    };
  }
}

/** Variables tmux must copy from the outer terminal so detection inside tmux can tell which terminal it is in. */
const TMUX_ENV_HINTS = ["KITTY_WINDOW_ID", "TERM_PROGRAM"];

/**
 * Album art support in this terminal. Doctor never changes tmux settings, while the TUI on
 * `tmux_passthrough = "auto"` turns passthrough on for its own pane: then there is nothing to probe here, only to say
 * so. In tmux only kitty placeholders survive, so the tmux settings matter for
 * kitty and Ghostty (and unrecognised terminals, which may be either); a terminal known to lack placeholders gets
 * text art in tmux whatever they are. Never an error: art falls back to text.
 */
async function imagesCheck(config: Config, t: DoctorDeps["terminal"]): Promise<Check> {
  const problems: string[] = [];
  const fixes: string[] = [];
  const mode = config.ui.images.tmux_passthrough;
  let passthrough = true;
  /** The TUI will turn passthrough on for its pane. */
  let selfEnabled = false;
  let placeholders = hasPlaceholders(t.env, null);
  if (t.env.TMUX) {
    const [pt, updateEnv, hints] = await Promise.all([
      tmuxPassthrough(t.run),
      tmuxUpdateEnvironment(t.run),
      tmuxHints(t.run),
    ]);
    passthrough = mode !== "off" && (pt === "on" || pt === "all");
    selfEnabled = mode === "auto" && pt === "off";
    placeholders = hasPlaceholders(t.env, hints);
    if (placeholders !== false) {
      if (pt === null) problems.push("tmux has no allow-passthrough (3.3+ needed)");
      else if (pt === "off") {
        problems.push(
          `tmux allow-passthrough is off${selfEnabled ? "; wv turns it on for its own pane" : ""}`,
        );
        fixes.push("set -g allow-passthrough on");
      }
      const missing = updateEnv ? TMUX_ENV_HINTS.filter((n) => !updateEnv.includes(n)) : [];
      if (missing.length > 0) {
        problems.push(`tmux update-environment lacks ${missing.join(", ")}`);
        fixes.push(`set -ga update-environment '${TMUX_ENV_HINTS.join(" ")}'`);
      }
    }
  }
  const notes: string[] = [];
  if (config.ui.images.protocol !== "auto")
    notes.push(`ui.images.protocol = ${config.ui.images.protocol}`);
  if (!config.ui.show_art) notes.push("ui.show_art is off");

  // With passthrough still off, a probe would wrongly predict text art for a terminal that will get kitty images.
  const probe = t.stdin.isTTY && t.stdout.isTTY && !(selfEnabled && placeholders !== false);
  const caps = probe
    ? await detectImages({
        images: {
          protocol: "auto",
          // Not "auto", which would change the pane's setting.
          tmux_passthrough: mode === "off" ? "off" : "force",
        },
        showArt: true,
        env: t.env,
        stdin: t.stdin,
        stdout: t.stdout,
        run: t.run,
      })
    : null;
  const graphics = caps !== null && caps.protocol !== "halfblock" && caps.protocol !== "none";
  // A kitty or Ghostty user without kitty art has something to fix; everyone else gets the best their terminal allows.
  const warn =
    placeholders === true &&
    mode !== "off" &&
    !selfEnabled &&
    (caps ? caps.protocol !== "kitty" : !passthrough);
  const probed =
    caps?.detail ??
    (selfEnabled && placeholders !== false
      ? `kitty graphics once wv starts${placeholders === null ? ", if this terminal has them" : ""}`
      : "not probed (not a terminal)");
  return {
    id: "images",
    title: "images",
    status: warn ? "warn" : graphics ? "ok" : "info",
    summary: [probed, ...notes, ...problems].join("; "),
    ...(fixes.length > 0 ? { fix: `add to ~/.tmux.conf: ${fixes.join(" and ")}` } : {}),
  };
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const env = deps.toolEnv;
  const [{ check: cfgCheck, config }, mpv, ffmpeg, ffprobe, ytdlp, node, qjs, librespot, deno] =
    await Promise.all([
      configCheck(deps.paths),
      detectTool("mpv", env),
      detectTool("ffmpeg", env),
      detectTool("ffprobe", env),
      detectTool("yt-dlp", env),
      detectTool("node", env),
      detectTool("qjs", env),
      detectTool("librespot", env),
      detectTool("deno", env),
    ]);
  const d = deps.distro;

  const checks: Check[] = [
    cfgCheck,
    requiredTool(mpv, "mpv", "mpv", d, "needed for playback"),
    requiredTool(ffmpeg, "ffmpeg", "ffmpeg", d, "needed to tag downloads"),
    requiredTool(ffprobe, "ffprobe", "ffmpeg", d, "needed to scan the local library"),
    ytdlpCheck(ytdlp, d),
    jsRuntimeCheck(config, node, qjs, deps),
  ];
  if (deno.path) {
    checks.push({
      id: "deno",
      title: "deno",
      status: "info",
      summary: `found ${deno.path}; never used (wv passes --no-js-runtimes)`,
    });
  }
  const wantsLibrespot =
    config.sources.spotify.enabled && config.sources.spotify.engine === "librespot";
  if (wantsLibrespot) {
    checks.push(
      librespot.path && librespot.version && librespotTooOld(librespot.version)
        ? {
            id: "librespot",
            title: "librespot",
            status: "error",
            summary: `${where(librespot)} is older than ${MIN_LIBRESPOT}, which Spotify's current backends need`,
            fix: installHint("librespot", d),
          }
        : requiredTool(
            librespot,
            "librespot",
            "librespot",
            d,
            "sources.spotify.engine = librespot needs it",
          ),
    );
    const user = librespotUser(librespotDirs(deps.paths).systemCacheDir);
    checks.push(
      user === null
        ? {
            id: "librespot-login",
            title: "librespot login",
            status: "error",
            summary: "librespot isn't logged in to Spotify",
            fix: LIBRESPOT_LOGIN_HINT,
          }
        : {
            id: "librespot-login",
            title: "librespot login",
            status: "ok",
            summary: user ? `logged in as ${user}` : "logged in",
          },
    );
  } else if (librespot.path) {
    checks.push({
      id: "librespot",
      title: "librespot",
      status: "info",
      summary: `${where(librespot)}; unused (optional engine)`,
    });
  }
  checks.push(
    await secretsCheck(deps.keyring, deps.paths.secretsFile, deps.distro),
    databaseCheck(deps.paths),
    runtimeDirCheck(deps.paths, deps.uid),
    libraryCheck(config, deps.paths),
    await imagesCheck(config, deps.terminal),
  );
  return { checks, ok: checks.every((c) => c.status !== "error") };
}
