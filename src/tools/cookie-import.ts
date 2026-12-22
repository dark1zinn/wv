import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Logger } from "../core/log.ts";
import { LoginError, shredFile } from "./browser-login.ts";
import { BROWSER_LABEL, browserFamily, type BrowserName, profileRootPath } from "./browsers.ts";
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
 * spec with each keyring, since yt-dlp's keyring guess fails on desktops it doesn't know (e.g. niri).
 */
export function ytdlpBrowserSpecs(o: {
  browser: BrowserName;
  profile?: string;
  env: Record<string, string | undefined>;
  home: string;
  platform?: NodeJS.Platform;
}): string[] {
  const platform = o.platform ?? process.platform;
  const { root, usual } = profileRootPath(o.browser, { env: o.env, home: o.home, platform });
  const underRoot = (p: string) => (isAbsolute(p) ? p : join(root, p));
  let name: string;
  let profile: string | undefined;
  switch (o.browser) {
    case "helium":
      // Not a yt-dlp browser: read it as chromium with an explicit profile dir.
      name = "chromium";
      profile = underRoot(o.profile ?? "Default");
      break;
    case "zen":
    case "librewolf":
      // Firefox forks: yt-dlp searches the dir for the most recently used cookies.sqlite.
      name = "firefox";
      profile = o.profile ? underRoot(o.profile) : root;
      break;
    case "firefox":
      name = o.browser;
      profile = o.profile;
      break;
    default:
      name = o.browser;
      // yt-dlp only knows the usual place, not where Flatpak and Snap put it.
      profile = usual ? o.profile : underRoot(o.profile ?? "");
  }
  const keyrings =
    platform === "linux" && browserFamily(o.browser) === "chromium" ? LINUX_KEYRINGS : [""];
  return keyrings.map((k) => `${name}${k ? `+${k}` : ""}${profile ? `:${profile}` : ""}`);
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
  const specs = ytdlpBrowserSpecs({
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
    await rm(dir, { recursive: true, force: true });
  }
  const label = BROWSER_LABEL[o.browser];
  if (best)
    throw new LoginError(
      "missing-cookies",
      `you aren't logged in to ${o.target.siteUrl} in ${label}${o.profile ? ` (profile ${o.profile})` : ""}; ` +
        `log in there and try again (missing cookies: ${best.join(", ")})`,
    );
  throw new LoginError("import-failed", `couldn't read ${label}'s cookies: ${failure}`);
}
