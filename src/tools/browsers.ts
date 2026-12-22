import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";

/** Installed web browsers, for the `browser` and `import` logins (PLAN §6.6). */

export type BrowserName =
  "chrome" | "chromium" | "brave" | "edge" | "vivaldi" | "firefox" | "zen" | "librewolf" | "helium";

export const BROWSER_LABEL: Record<BrowserName, string> = {
  chrome: "Chrome",
  chromium: "Chromium",
  brave: "Brave",
  edge: "Edge",
  vivaldi: "Vivaldi",
  firefox: "Firefox",
  zen: "Zen",
  librewolf: "LibreWolf",
  helium: "Helium",
};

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

interface BrowserSpec {
  family: BrowserFamily;
  /** Commands looked up on PATH. */
  commands: string[];
  /**
   * Where Linux builds keep profiles: the usual place first, then Flatpak and Snap. Relative to `$XDG_CONFIG_HOME`, or
   * to the home directory with `~/`.
   */
  linuxRoots: [string, ...string[]];
  /** macOS app bundle binary and profile root relative to `~/Library/Application Support`. */
  mac: { app: string; root: string };
}

const SPECS: Record<BrowserName, BrowserSpec> = {
  helium: {
    family: "chromium",
    commands: ["helium", "helium-browser"],
    linuxRoots: ["net.imput.helium"],
    mac: { app: "/Applications/Helium.app/Contents/MacOS/Helium", root: "net.imput.helium" },
  },
  chromium: {
    family: "chromium",
    commands: ["chromium", "chromium-browser"],
    linuxRoots: [
      "chromium",
      "~/snap/chromium/common/chromium",
      "~/.var/app/org.chromium.Chromium/config/chromium",
    ],
    mac: { app: "/Applications/Chromium.app/Contents/MacOS/Chromium", root: "Chromium" },
  },
  chrome: {
    family: "chromium",
    commands: ["google-chrome-stable", "google-chrome", "chrome"],
    linuxRoots: ["google-chrome", "~/.var/app/com.google.Chrome/config/google-chrome"],
    mac: {
      app: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      root: "Google/Chrome",
    },
  },
  brave: {
    family: "chromium",
    commands: ["brave", "brave-browser", "brave-browser-stable"],
    linuxRoots: [
      "BraveSoftware/Brave-Browser",
      "~/snap/brave/current/.config/BraveSoftware/Brave-Browser",
      "~/.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser",
    ],
    mac: {
      app: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      root: "BraveSoftware/Brave-Browser",
    },
  },
  vivaldi: {
    family: "chromium",
    commands: ["vivaldi", "vivaldi-stable"],
    linuxRoots: ["vivaldi", "~/.var/app/com.vivaldi.Vivaldi/config/vivaldi"],
    mac: { app: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi", root: "Vivaldi" },
  },
  edge: {
    family: "chromium",
    commands: ["microsoft-edge", "microsoft-edge-stable"],
    linuxRoots: ["microsoft-edge", "~/.var/app/com.microsoft.Edge/config/microsoft-edge"],
    mac: {
      app: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      root: "Microsoft Edge",
    },
  },
  firefox: {
    family: "firefox",
    commands: ["firefox"],
    // yt-dlp looks in the same places. New installations since Firefox 147 follow XDG_CONFIG_HOME.
    linuxRoots: [
      "~/.mozilla/firefox",
      "mozilla/firefox",
      "~/snap/firefox/common/.mozilla/firefox",
      "~/.var/app/org.mozilla.firefox/config/mozilla/firefox",
      "~/.var/app/org.mozilla.firefox/.mozilla/firefox",
    ],
    mac: { app: "/Applications/Firefox.app/Contents/MacOS/firefox", root: "Firefox" },
  },
  zen: {
    family: "firefox",
    commands: ["zen", "zen-browser"],
    linuxRoots: ["~/.zen", "zen", "~/.var/app/app.zen_browser.zen/.zen"],
    mac: { app: "/Applications/Zen.app/Contents/MacOS/zen", root: "zen" },
  },
  librewolf: {
    family: "firefox",
    commands: ["librewolf"],
    linuxRoots: [
      "~/.librewolf",
      "librewolf/librewolf",
      "~/.var/app/io.gitlab.librewolf-community/.librewolf",
    ],
    mac: { app: "/Applications/LibreWolf.app/Contents/MacOS/librewolf", root: "librewolf" },
  },
};

/** In no order of preference: which one to use follows from the user's system, never from this list. */
export const BROWSER_NAMES = Object.keys(BROWSER_LABEL) as BrowserName[];

export function isBrowserName(s: string): s is BrowserName {
  return Object.hasOwn(SPECS, s);
}

export function browserFamily(name: BrowserName): BrowserFamily {
  return SPECS[name].family;
}

export interface DetectOptions {
  env: Record<string, string | undefined>;
  home: string;
  /** PATH lookup; defaults to `Bun.which` with `env.PATH`. */
  which?: (cmd: string) => string | null;
  exists?: (path: string) => boolean;
  /** When the cookies below a profile root last changed; null when it has none. Defaults to looking at the files. */
  lastUsed?: (root: string, family: BrowserFamily) => number | null;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

const COOKIE_FILES: Record<BrowserFamily, Bun.Glob[]> = {
  chromium: ["Cookies", "*/Cookies", "*/Network/Cookies"].map((p) => new Bun.Glob(p)),
  firefox: ["cookies.sqlite", "*/cookies.sqlite", "Profiles/*/cookies.sqlite"].map(
    (p) => new Bun.Glob(p),
  ),
};

function cookiesChangedAt(root: string, family: BrowserFamily): number | null {
  let newest: number | null = null;
  try {
    for (const files of COOKIE_FILES[family])
      for (const file of files.scanSync({ cwd: root, absolute: true }))
        newest = Math.max(newest ?? 0, statSync(file).mtimeMs);
  } catch {
    // Not there, or not readable: nothing to import from it.
  }
  return newest;
}

type RootOptions = Pick<DetectOptions, "env" | "home" | "platform" | "lastUsed">;

function profileRoots(name: BrowserName, o: RootOptions): [string, ...string[]] {
  const spec = SPECS[name];
  if ((o.platform ?? process.platform) === "darwin")
    return [join(o.home, "Library", "Application Support", spec.mac.root)];
  const config = o.env.XDG_CONFIG_HOME || join(o.home, ".config");
  return spec.linuxRoots.map((r) =>
    r.startsWith("~/") ? join(o.home, r.slice(2)) : join(config, r),
  ) as [string, ...string[]];
}

/** The profile root whose cookies changed last, and when; null when the browser has no cookies on this machine. */
function usedRoot(name: BrowserName, o: RootOptions): { root: string; at: number } | null {
  const lastUsed = o.lastUsed ?? cookiesChangedAt;
  let best: { root: string; at: number } | null = null;
  for (const root of profileRoots(name, o)) {
    const at = lastUsed(root, SPECS[name].family);
    if (at !== null && (!best || at > best.at)) best = { root, at };
  }
  return best;
}

/** Where a browser keeps its profiles: the place in use, else the usual one (`usual`). */
export function profileRootPath(
  name: BrowserName,
  o: RootOptions,
): { root: string; usual: boolean } {
  const [usual] = profileRoots(name, o);
  const root = usedRoot(name, o)?.root ?? usual;
  return { root, usual: root === usual };
}

/** Browsers with a binary or a profile on this machine, the most recently used first. */
export function detectBrowsers(o: DetectOptions): InstalledBrowser[] {
  const which =
    o.which ?? ((cmd: string) => Bun.which(cmd, o.env.PATH ? { PATH: o.env.PATH } : {}));
  const exists = o.exists ?? existsSync;
  const mac = (o.platform ?? process.platform) === "darwin";
  const out: InstalledBrowser[] = [];
  for (const name of BROWSER_NAMES) {
    const spec = SPECS[name];
    let executable: string | null = null;
    for (const cmd of spec.commands) {
      executable = which(cmd);
      if (executable) break;
    }
    if (!executable && mac && exists(spec.mac.app)) executable = spec.mac.app;
    const used = usedRoot(name, o);
    if (!executable && !used) continue;
    out.push({
      name,
      family: spec.family,
      executable,
      profileRoot: used?.root ?? null,
      usedAt: used?.at ?? null,
    });
  }
  return out.sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0));
}

/** Desktop entries (`firefox_firefox.desktop`, `com.google.Chrome.desktop`) and macOS bundle ids; forks first. */
const ID_PATTERNS: [RegExp, BrowserName][] = [
  [/librewolf/i, "librewolf"],
  [/(^|[^a-z])zen([^a-z]|$)/i, "zen"],
  [/helium/i, "helium"],
  [/brave/i, "brave"],
  [/vivaldi/i, "vivaldi"],
  [/microsoft[-.]edge/i, "edge"],
  [/chromium/i, "chromium"],
  [/google[-.]chrome/i, "chrome"],
  [/firefox/i, "firefox"],
];

export function browserFromId(id: string): BrowserName | null {
  return ID_PATTERNS.find(([re]) => re.test(id))?.[1] ?? null;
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

/** The browser the desktop opens links with; null when it can't be told or wv doesn't know it. */
export async function defaultBrowser(o: {
  env: Record<string, string | undefined>;
  home: string;
  platform?: NodeJS.Platform;
  read?: ReadCommand;
}): Promise<BrowserName | null> {
  const read = o.read ?? readCommand;
  if ((o.platform ?? process.platform) === "darwin") {
    const plist = join(
      o.home,
      "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
    );
    const json = await read(["plutil", "-convert", "json", "-o", "-", plist], o.env);
    const r = v.safeParse(v.pipe(v.string(), v.parseJson(), LaunchHandlers), json);
    if (!r.success) return null;
    const https = r.output.LSHandlers.find((h) => h.LSHandlerURLScheme === "https");
    return browserFromId(https?.LSHandlerRoleAll ?? "");
  }
  const id =
    (await read(["xdg-settings", "get", "default-web-browser"], o.env)) ||
    (await read(["xdg-mime", "query", "default", "x-scheme-handler/https"], o.env));
  return browserFromId(id ?? "");
}

export interface ImportBrowsers {
  /** The one to try without asking: the default browser, or the only one there is. */
  preferred: BrowserName | null;
  /** Every browser with cookies to read, the most recently used first. */
  found: BrowserName[];
}

/** The browsers a login can be read from. */
export async function importBrowsers(
  o: DetectOptions & { read?: ReadCommand },
): Promise<ImportBrowsers> {
  const found = detectBrowsers(o)
    .filter((b) => b.profileRoot !== null)
    .map((b) => b.name);
  if (found.length < 2) return { preferred: found[0] ?? null, found };
  const usual = await defaultBrowser(o);
  return { preferred: usual && found.includes(usual) ? usual : null, found };
}
