import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import * as v from "valibot";

/**
 * Web browsers on this machine, for the `browser` and `import` logins (PLAN §6.6). Which browser it is hardly matters:
 * all but Safari are built on Chromium or Firefox and keep their profiles the way their base does, so they are found by
 * those files, not by name.
 */

/** `chrome`, `firefox`, `zen`, …; for a browser wv has no entry for, the name of its profile folder (`floorp`). */
export type BrowserName = string;

export type BrowserFamily = "chromium" | "firefox";

export interface InstalledBrowser {
  name: BrowserName;
  family: BrowserFamily;
  /** Path of the binary that starts it; null when only its profile was found. */
  executable: string | null;
  /**
   * Directory holding its profiles (`Default`, `Profile 1`, … or Firefox's `*.default-release`); null when none has
   * cookies.
   */
  profileRoot: string | null;
  /** When its cookies last changed (epoch ms); null without a profile. */
  usedAt: number | null;
}

interface KnownBrowser {
  label: string;
  family: BrowserFamily;
  /** Commands looked up on PATH. */
  commands: string[];
  /** macOS app bundle binary. */
  macApp: string;
}

/** Only for nicer labels and for starting the browser; reading a login works without an entry here. */
const KNOWN: Record<string, KnownBrowser> = {
  chrome: {
    label: "Chrome",
    family: "chromium",
    commands: ["google-chrome-stable", "google-chrome", "chrome"],
    macApp: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  },
  chromium: {
    label: "Chromium",
    family: "chromium",
    commands: ["chromium", "chromium-browser"],
    macApp: "/Applications/Chromium.app/Contents/MacOS/Chromium",
  },
  brave: {
    label: "Brave",
    family: "chromium",
    commands: ["brave", "brave-browser", "brave-browser-stable"],
    macApp: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  },
  edge: {
    label: "Edge",
    family: "chromium",
    commands: ["microsoft-edge", "microsoft-edge-stable"],
    macApp: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  },
  vivaldi: {
    label: "Vivaldi",
    family: "chromium",
    commands: ["vivaldi", "vivaldi-stable"],
    macApp: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
  },
  firefox: {
    label: "Firefox",
    family: "firefox",
    commands: ["firefox"],
    macApp: "/Applications/Firefox.app/Contents/MacOS/firefox",
  },
  zen: {
    label: "Zen",
    family: "firefox",
    commands: ["zen", "zen-browser", "zen-beta", "zen-twilight"],
    macApp: "/Applications/Zen.app/Contents/MacOS/zen",
  },
  librewolf: {
    label: "LibreWolf",
    family: "firefox",
    commands: ["librewolf"],
    macApp: "/Applications/LibreWolf.app/Contents/MacOS/librewolf",
  },
  helium: {
    label: "Helium",
    family: "chromium",
    commands: ["helium", "helium-browser"],
    macApp: "/Applications/Helium.app/Contents/MacOS/Helium",
  },
};

/** Profile folders called something else than their browser. */
const FOLDER_NAMES: Record<string, BrowserName> = {
  "google-chrome": "chrome",
  "brave-browser": "brave",
  "microsoft-edge": "edge",
};

/** Browsers with an entry above, for shell completions. Others work too. */
export const KNOWN_BROWSERS: BrowserName[] = Object.keys(KNOWN);

export function browserLabel(name: BrowserName): string {
  return (
    KNOWN[name]?.label ??
    name.replace(/(^|-)([a-z])/g, (_, dash, c) => (dash ? " " : "") + c.toUpperCase())
  );
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** `.zen` → zen, `net.imput.helium` → helium, `BraveSoftware/Brave-Browser` → brave, `Arc/User Data` → arc. */
function nameOfFolder(path: string): BrowserName {
  const parts = path.split("/");
  let folder = parts.at(-1)!;
  if (folder === "User Data" && parts.length > 1) folder = parts.at(-2)!;
  if (/^[^.]+\.[^.]+\.[^.]+$/.test(folder)) folder = folder.slice(folder.lastIndexOf(".") + 1);
  const name = slug(folder);
  return FOLDER_NAMES[name] ?? name;
}

export interface ProfileOptions {
  env: Record<string, string | undefined>;
  home: string;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface DetectOptions extends ProfileOptions {
  /** PATH lookup; defaults to `Bun.which` with `env.PATH`. */
  which?: (cmd: string) => string | null;
  exists?: (path: string) => boolean;
}

const COOKIE_FILES: Record<BrowserFamily, Bun.Glob[]> = {
  chromium: ["Cookies", "*/Cookies", "*/Network/Cookies"].map((p) => new Bun.Glob(p)),
  // A running Firefox writes to the -wal file first.
  firefox: ["cookies.sqlite", "*/cookies.sqlite", "Profiles/*/cookies.sqlite"].flatMap((p) => [
    new Bun.Glob(p),
    new Bun.Glob(`${p}-wal`),
  ]),
};

/** The cookie database below a profile folder that changed last. */
export function newestCookies(
  root: string,
  family: BrowserFamily,
): { file: string; at: number } | null {
  let newest: { file: string; at: number } | null = null;
  try {
    for (const files of COOKIE_FILES[family])
      for (const file of files.scanSync({ cwd: root, absolute: true, followSymlinks: true })) {
        // Thunderbird is built on Firefox too; only a mail profile has an address book.
        if (family === "firefox" && existsSync(join(dirname(file), "abook.sqlite"))) continue;
        const at = statSync(file).mtimeMs;
        if (!newest || at > newest.at) newest = { file: file.replace(/-wal$/, ""), at };
      }
  } catch {
    // Not readable: nothing to import from it.
  }
  return newest;
}

const LocalState = v.object({ profile: v.object({ info_cache: v.record(v.string(), v.any()) }) });

/** Electron apps (Discord, Obsidian, …) have a `Local State` too, but only browsers list profiles in it. */
function listsProfiles(file: string): boolean {
  try {
    return v.is(LocalState, JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return false;
  }
}

/** Dot folders in a home that hold no browser profiles but may be large, or are looked at separately. */
const SKIPPED = new Set([".cache", ".local", ".config", ".var"]);

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

export interface BrowserProfiles {
  family: BrowserFamily;
  root: string;
  /** When its cookies last changed (epoch ms). */
  usedAt: number;
}

/**
 * Where each browser keeps its profiles, by browser; only those with cookies. Firefox and its forks have a
 * `profiles.ini` there, Chromium and its forks a `Local State`. A browser with several places (a leftover next to a
 * Flatpak, say) counts with the one used last.
 */
export function findProfiles(o: ProfileOptions): Map<BrowserName, BrowserProfiles> {
  const found = new Map<BrowserName, BrowserProfiles>();
  const seen = new Set<string>();
  const add = (root: string, folder: string, family: BrowserFamily) => {
    const real = realpathSync(root);
    if (seen.has(real)) return;
    seen.add(real);
    const usedAt = newestCookies(root, family)?.at;
    if (usedAt === undefined) return;
    const name = nameOfFolder(folder);
    const known = found.get(name);
    if (name && (!known || usedAt > known.usedAt)) found.set(name, { family, root, usedAt });
  };
  /** Looks at a folder, then at the folders in it. */
  const visit = (base: string, folder: string, chromium: boolean, deeper: boolean) => {
    // Throwaway profiles that Chromium makes for itself, left behind by a crash.
    if (folder.includes("scoped_dir")) return;
    const dir = join(base, folder);
    if (existsSync(join(dir, "profiles.ini"))) return add(dir, folder, "firefox");
    if (chromium && existsSync(join(dir, "Local State"))) {
      if (listsProfiles(join(dir, "Local State"))) add(dir, folder, "chromium");
      return;
    }
    if (deeper) for (const d of subdirs(dir)) visit(base, `${folder}/${d}`, chromium, false);
  };
  /** Firefox and forks use dot folders in the home directory (or XDG_CONFIG_HOME), Chromium only the latter. */
  const home = (dir: string, config: string) => {
    for (const d of subdirs(dir))
      if (d.startsWith(".") && !SKIPPED.has(d)) visit(dir, d, false, true);
    for (const d of subdirs(config)) visit(config, d, true, true);
  };

  if ((o.platform ?? process.platform) === "darwin") {
    const support = join(o.home, "Library", "Application Support");
    for (const d of subdirs(support)) visit(support, d, true, true);
    return found;
  }
  home(o.home, o.env.XDG_CONFIG_HOME || join(o.home, ".config"));
  const flatpaks = join(o.home, ".var", "app");
  for (const app of subdirs(flatpaks)) home(join(flatpaks, app), join(flatpaks, app, "config"));
  const snaps = join(o.home, "snap");
  for (const snap of subdirs(snaps)) {
    const current = join(snaps, snap, "current");
    home(current, join(current, ".config"));
    const common = join(snaps, snap, "common");
    home(common, common);
  }
  return found;
}

/** The base of a browser wv has an entry for; null for others (their profile tells). */
export function knownFamily(name: BrowserName): BrowserFamily | null {
  return KNOWN[name]?.family ?? null;
}

/** Browsers with a binary or a profile on this machine, the most recently used first. */
export function detectBrowsers(o: DetectOptions): InstalledBrowser[] {
  const which =
    o.which ?? ((cmd: string) => Bun.which(cmd, o.env.PATH ? { PATH: o.env.PATH } : {}));
  const exists = o.exists ?? existsSync;
  const mac = (o.platform ?? process.platform) === "darwin";
  const profiles = findProfiles(o);
  const out: InstalledBrowser[] = [];
  for (const name of new Set([...KNOWN_BROWSERS, ...profiles.keys()])) {
    const known = KNOWN[name];
    const used = profiles.get(name);
    let executable: string | null = null;
    for (const cmd of known?.commands ?? [name]) {
      executable = which(cmd);
      if (executable) break;
    }
    if (!executable && mac && known && exists(known.macApp)) executable = known.macApp;
    const family = used?.family ?? known?.family;
    if (!family || (!executable && !used)) continue;
    out.push({
      name,
      family,
      executable,
      profileRoot: used?.root ?? null,
      usedAt: used?.usedAt ?? null,
    });
  }
  return out.sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0));
}

/**
 * Which of these browsers a desktop entry (`firefox_firefox.desktop`, `app.zen_browser.zen.desktop`) or macOS bundle id
 * belongs to; the longest name wins, so `google-chrome-beta` isn't taken for `chrome`.
 */
export function matchBrowser(id: string, names: BrowserName[]): BrowserName | null {
  const words = `-${slug(id.replace("edgemac", "edge"))}-`;
  return (
    names.toSorted((a, b) => b.length - a.length).find((n) => words.includes(`-${n}-`)) ?? null
  );
}

/** Runs a command and returns its output; null when it's missing, fails or hangs. */
export type ReadCommand = (
  argv: [string, ...string[]],
  env: Record<string, string | undefined>,
) => Promise<string | null>;

const readCommand: ReadCommand = async (argv, env) => {
  try {
    const p = Bun.spawn(argv, {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
    });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out.trim() : null;
  } catch {
    return null;
  }
};

const LaunchHandlers = v.object({
  LSHandlers: v.array(
    v.object({
      LSHandlerURLScheme: v.optional(v.string()),
      LSHandlerRoleAll: v.optional(v.string()),
    }),
  ),
});

/** Desktop entry or bundle id of what the desktop opens links with; null when it can't be told. */
export async function defaultBrowserId(o: {
  env: Record<string, string | undefined>;
  home: string;
  platform?: NodeJS.Platform;
  read?: ReadCommand;
}): Promise<string | null> {
  const read = o.read ?? readCommand;
  if ((o.platform ?? process.platform) === "darwin") {
    const plist = join(
      o.home,
      "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
    );
    const json = await read(["plutil", "-convert", "json", "-o", "-", plist], o.env);
    const r = v.safeParse(v.pipe(v.string(), v.parseJson(), LaunchHandlers), json);
    if (!r.success) return null;
    return (
      r.output.LSHandlers.find((h) => h.LSHandlerURLScheme === "https")?.LSHandlerRoleAll ?? null
    );
  }
  return (
    (await read(["xdg-settings", "get", "default-web-browser"], o.env)) ||
    (await read(["xdg-mime", "query", "default", "x-scheme-handler/https"], o.env)) ||
    null
  );
}

export interface ImportBrowsers {
  /** The one to try without asking: the default browser, or the only one there is. */
  preferred: BrowserName | null;
  /** Every browser with cookies to read, the most recently used first. */
  found: BrowserName[];
}

/** The browsers a login can be read from. */
export async function importBrowsers(
  o: ProfileOptions & { read?: ReadCommand },
): Promise<ImportBrowsers> {
  const found = [...findProfiles(o)].sort(([, a], [, b]) => b.usedAt - a.usedAt).map(([n]) => n);
  if (found.length < 2) return { preferred: found[0] ?? null, found };
  const id = await defaultBrowserId(o);
  return { preferred: id ? matchBrowser(id, found) : null, found };
}
