import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Logger } from "../core/log.ts";
import { LoginError, shredFile } from "./browser-login.ts";
import {
  browserLabel,
  type BrowserName,
  findProfiles,
  knownFamily,
  newestCookies,
} from "./browsers.ts";
import {
  type Cookie,
  type CookieTarget,
  missingCookies,
  parseNetscapeJar,
  selectCookies,
} from "./cookies.ts";

/**
 * The `import` login (PLAN §6.6): yt-dlp reads (and decrypts) the cookies of the user's everyday browser profile and
 * writes them to a jar on tmpfs; wv keeps the target's cookies and shreds the jar.
 */

export interface RunResult {
  /** null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type RunCommand = (
  argv: string[],
  o: { env: Record<string, string | undefined>; timeoutMs: number },
) => Promise<RunResult>;

export interface ImportOptions {
  target: CookieTarget;
  browser: BrowserName;
  /** Profile name (`Default`, `Profile 1`, `abcd.default-release`) or directory path. */
  profile?: string;
  /** yt-dlp binary. */
  ytdlp: string;
  /** Parent of the temporary jar dir; should be tmpfs (`$XDG_RUNTIME_DIR/wv`). */
  runtimeDir: string;
  /** yt-dlp needs DBUS_SESSION_BUS_ADDRESS / desktop variables to reach the keyring. */
  env: Record<string, string | undefined>;
  log: Logger;
  spawn?: RunCommand;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/** Per attempt; a keyring unlock prompt can keep yt-dlp waiting. */
const RUN_TIMEOUT_MS = 120_000;
/** Linux keyrings to try, in order, when the default pick can't decrypt a chromium-family profile. */
const LINUX_KEYRINGS = ["", "gnomekeyring", "kwallet6", "kwallet"] as const;
/** Chromium browsers yt-dlp knows; the name decides which keyring entry it takes the cookie key from. */
const YTDLP_CHROMIUM = new Set([
  "chrome",
  "chromium",
  "brave",
  "edge",
  "vivaldi",
  "opera",
  "whale",
]);
const JAR_HEADER = "# Netscape HTTP Cookie File\n";
const DECRYPT_FAILED_RE = /could not be decrypted|cannot decrypt/i;

const defaultRun: RunCommand = async (argv, o) => {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: o.env,
    timeout: o.timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    code: proc.signalCode ? null : code,
    stdout,
    stderr,
    timedOut: proc.signalCode === "SIGKILL",
  };
};

/**
 * The `--cookies-from-browser` values to try, in order: the plain spec, then (chromium family on Linux) the same
 * spec with each keyring, since yt-dlp's keyring guess fails on desktops it doesn't know (e.g. niri). yt-dlp gets the
 * folder wv found and searches it for the cookies changed last; it only knows a few browsers' usual places by itself.
 */
export function ytdlpBrowserSpecs(o: {
  browser: BrowserName;
  profile?: string;
  env: Record<string, string | undefined>;
  home: string;
  platform?: NodeJS.Platform;
}): string[] {
  const platform = o.platform ?? process.platform;
  const profiles = findProfiles({ env: o.env, home: o.home, platform });
  const found = profiles.get(o.browser);
  const family = found?.family ?? knownFamily(o.browser);
  let dir = found?.root;
  if (o.profile) {
    if (isAbsolute(o.profile)) dir = o.profile;
    // Firefox on macOS keeps its profiles one folder down.
    else if (dir)
      dir = [join(dir, "Profiles", o.profile), join(dir, o.profile)].find((d) => existsSync(d));
  }
  if (!family || !dir) {
    const what = found
      ? `no profile ${o.profile} in ${browserLabel(o.browser)}`
      : `no ${browserLabel(o.browser)} profile`;
    const others = found ? "" : `; browsers here: ${[...profiles.keys()].join(", ") || "none"}`;
    throw new LoginError("import-failed", `found ${what} on this computer${others}`);
  }
  if (family === "firefox") return [`firefox:${dir}`];
  // Forks mostly keep Chromium's keyring entry, some take Chrome's.
  const names = YTDLP_CHROMIUM.has(o.browser)
    ? [o.browser]
    : o.browser === "helium"
      ? ["chromium"]
      : ["chromium", "chrome"];
  const keyrings = platform === "linux" ? LINUX_KEYRINGS : [""];
  return names.flatMap((n) => keyrings.map((k) => `${n}${k ? `+${k}` : ""}:${dir}`));
}

/**
 * Copies a Firefox cookie database into `dir` and returns the copy's folder. A running Firefox keeps fresh cookies, such
 * as the login the user just made, in the `-wal` file for hours; yt-dlp copies only the database and misses them.
 */
async function copyFirefoxCookies(profiles: string, dir: string): Promise<string | null> {
  const file = newestCookies(profiles, "firefox")?.file;
  if (!file || !existsSync(`${file}-wal`)) return null;
  const copy = join(dir, "cookies.sqlite");
  await copyFile(file, copy);
  await copyFile(`${file}-wal`, `${copy}-wal`);
  const db = new Database(copy);
  try {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return dir;
}

/** The last `ERROR:` line yt-dlp printed (or its last line). */
function errorLine(r: RunResult): string {
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).filter((l) => l.trim() !== "");
  return (lines.findLast((l) => l.startsWith("ERROR:")) ?? lines.at(-1) ?? "").replace(
    /^ERROR:\s*/,
    "",
  );
}

/**
 * Read the target's cookies from a browser profile through yt-dlp. Throws `LoginError` `missing-cookies` when the
 * profile isn't logged in to the site, `import-failed` when yt-dlp can't read it at all.
 */
export async function importBrowserCookies(o: ImportOptions): Promise<Cookie[]> {
  const run = o.spawn ?? defaultRun;
  let specs = ytdlpBrowserSpecs({
    browser: o.browser,
    env: o.env,
    home: o.env.HOME || homedir(),
    ...(o.profile ? { profile: o.profile } : {}),
    ...(o.platform ? { platform: o.platform } : {}),
  });
  const log = o.log.child({ browser: o.browser });
  await mkdir(o.runtimeDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(o.runtimeDir, "import-"));
  await chmod(dir, 0o700);
  const jar = join(dir, "cookies.txt");
  let best: string[] | null = null;
  let failure = "";
  try {
    const firefox = specs[0]!.match(/^firefox:(.*)$/s)?.[1];
    const copy = firefox && (await copyFirefoxCookies(firefox, dir));
    if (copy) specs = [`firefox:${copy}`];
    for (const spec of specs) {
      // yt-dlp loads the jar before saving into it, so it has to exist and carry the header; creating it here also
      // fixes its mode at 0600 whatever the umask.
      await writeFile(jar, JAR_HEADER, { mode: 0o600 });
      // No URL: `--rm-cache-dir` makes yt-dlp exit cleanly without any request, and it saves the jar on the way out.
      const r = await run(
        [
          o.ytdlp,
          "--ignore-config",
          "--cookies-from-browser",
          spec,
          "--cookies",
          jar,
          "--cache-dir",
          join(dir, "cache"),
          "--rm-cache-dir",
        ],
        { env: o.env, timeoutMs: RUN_TIMEOUT_MS },
      );
      const keyring = spec.match(/^[^+:]+\+([^:]+)/)?.[1] ?? "auto";
      if (r.timedOut) {
        failure = "yt-dlp timed out reading the browser profile (is a keyring unlock prompt open?)";
        log.warn("cookie import timed out", { keyring });
        continue;
      }
      if (r.code !== 0) {
        failure = errorLine(r) || `yt-dlp exited with ${r.code}`;
        log.warn("cookie import failed", { keyring, error: failure });
        // A missing profile won't appear with another keyring.
        if (/could not find/i.test(failure)) break;
        continue;
      }
      const all = parseNetscapeJar(await readFile(jar, "utf8"));
      await shredFile(jar);
      const kept = selectCookies(all, o.target);
      const missing = missingCookies(kept, o.target);
      log.info("cookies read from browser profile", {
        keyring,
        total: all.length,
        kept: kept.length,
      });
      if (missing.length === 0) return kept;
      if (!best || missing.length < best.length) best = missing;
      // Only another keyring can help, and only when this one left cookies encrypted.
      if (!DECRYPT_FAILED_RE.test(`${r.stdout}\n${r.stderr}`)) break;
    }
  } finally {
    await shredFile(jar);
    await shredFile(join(dir, "cookies.sqlite"));
    await rm(dir, { recursive: true, force: true });
  }
  const label = browserLabel(o.browser);
  if (best)
    throw new LoginError(
      "missing-cookies",
      `you aren't logged in to ${o.target.siteUrl} in ${label}${o.profile ? ` (profile ${o.profile})` : ""}; ` +
        `log in there and try again (missing cookies: ${best.join(", ")})`,
    );
  throw new LoginError("import-failed", `couldn't read ${label}'s cookies: ${failure}`);
}
