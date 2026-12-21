import { existsSync } from "node:fs";
import { join } from "node:path";

/** Installed web browsers, for the `browser` and `import` logins (PLAN §6.6). */

export type BrowserName =
  "helium" | "chrome" | "chromium" | "brave" | "edge" | "vivaldi" | "firefox" | "zen" | "librewolf";

export type BrowserFamily = "chromium" | "firefox";

export interface InstalledBrowser {
  name: BrowserName;
  family: BrowserFamily;
  /** Path of the binary that starts it; null when only its profile was found. */
  executable: string | null;
  /** Directory holding its profiles (`Default`, `Profile 1`, … or Firefox's `*.default-release`); null when absent. */
  profileRoot: string | null;
}

interface BrowserSpec {
  family: BrowserFamily;
  /** Commands looked up on PATH. */
  commands: string[];
  /** Linux profile root relative to `$XDG_CONFIG_HOME` (chromium family) or `$HOME` (firefox family). */
  linuxRoot: string;
  /** macOS app bundle binary and profile root relative to `~/Library/Application Support`. */
  mac: { app: string; root: string };
}

const SPECS: Record<BrowserName, BrowserSpec> = {
  helium: {
    family: "chromium",
    commands: ["helium", "helium-browser"],
    linuxRoot: "net.imput.helium",
    mac: { app: "/Applications/Helium.app/Contents/MacOS/Helium", root: "net.imput.helium" },
  },
  chromium: {
    family: "chromium",
    commands: ["chromium", "chromium-browser"],
    linuxRoot: "chromium",
    mac: { app: "/Applications/Chromium.app/Contents/MacOS/Chromium", root: "Chromium" },
  },
  chrome: {
    family: "chromium",
    commands: ["google-chrome-stable", "google-chrome", "chrome"],
    linuxRoot: "google-chrome",
    mac: {
      app: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      root: "Google/Chrome",
    },
  },
  brave: {
    family: "chromium",
    commands: ["brave", "brave-browser", "brave-browser-stable"],
    linuxRoot: "BraveSoftware/Brave-Browser",
    mac: {
      app: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      root: "BraveSoftware/Brave-Browser",
    },
  },
  vivaldi: {
    family: "chromium",
    commands: ["vivaldi", "vivaldi-stable"],
    linuxRoot: "vivaldi",
    mac: { app: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi", root: "Vivaldi" },
  },
  edge: {
    family: "chromium",
    commands: ["microsoft-edge", "microsoft-edge-stable"],
    linuxRoot: "microsoft-edge",
    mac: {
      app: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      root: "Microsoft Edge",
    },
  },
  firefox: {
    family: "firefox",
    commands: ["firefox"],
    linuxRoot: ".mozilla/firefox",
    mac: { app: "/Applications/Firefox.app/Contents/MacOS/firefox", root: "Firefox" },
  },
  zen: {
    family: "firefox",
    commands: ["zen", "zen-browser"],
    linuxRoot: ".zen",
    mac: { app: "/Applications/Zen.app/Contents/MacOS/zen", root: "zen" },
  },
  librewolf: {
    family: "firefox",
    commands: ["librewolf"],
    linuxRoot: ".librewolf",
    mac: { app: "/Applications/LibreWolf.app/Contents/MacOS/librewolf", root: "librewolf" },
  },
};

/** Detection order: the chromium family in login-window preference, then the firefox family. */
export const BROWSER_NAMES: readonly BrowserName[] = [
  "helium",
  "chromium",
  "chrome",
  "brave",
  "vivaldi",
  "edge",
  "firefox",
  "zen",
  "librewolf",
];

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
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/** Where a browser keeps its profiles on this platform (whether or not it exists). */
export function profileRootPath(
  name: BrowserName,
  o: Pick<DetectOptions, "env" | "home" | "platform">,
): string {
  const spec = SPECS[name];
  if ((o.platform ?? process.platform) === "darwin")
    return join(o.home, "Library", "Application Support", spec.mac.root);
  if (spec.family === "firefox") return join(o.home, spec.linuxRoot);
  return join(o.env.XDG_CONFIG_HOME || join(o.home, ".config"), spec.linuxRoot);
}

/** Browsers with a binary or a profile on this machine, in `BROWSER_NAMES` order. */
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
    const root = profileRootPath(name, o);
    const profileRoot = exists(root) ? root : null;
    if (executable || profileRoot) out.push({ name, family: spec.family, executable, profileRoot });
  }
  return out;
}
