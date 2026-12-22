import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BrowserName,
  browserFromId,
  defaultBrowser,
  detectBrowsers,
  importBrowsers,
} from "../../../src/tools/browsers.ts";
import { ytdlpBrowserSpecs } from "../../../src/tools/cookie-import.ts";

const HOME = "/home/u";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A home directory with these cookie files; each one is a minute newer than the one before. */
function home(...cookieFiles: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "wv-browsers-"));
  dirs.push(dir);
  cookieFiles.forEach((f, i) => {
    const file = join(dir, f);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    utimesSync(file, 1000 + i * 60, 1000 + i * 60);
  });
  return dir;
}

describe("detectBrowsers", () => {
  test("lists what is really used, the most recent first; a folder without cookies doesn't count", () => {
    const h = home(
      ".config/net.imput.helium/Default/Cookies",
      ".config/google-chrome/Profile 1/Network/Cookies",
      ".mozilla/firefox/x.default-release/cookies.sqlite",
      ".config/chromium/Default/Preferences",
    );
    const found = detectBrowsers({
      env: {},
      home: h,
      platform: "linux",
      which: (c) => (c === "brave" ? "/usr/bin/brave" : null),
    });
    expect(found.map((b) => [b.name, b.profileRoot, b.executable])).toEqual([
      ["firefox", `${h}/.mozilla/firefox`, null],
      ["chrome", `${h}/.config/google-chrome`, null],
      ["helium", `${h}/.config/net.imput.helium`, null],
      ["brave", null, "/usr/bin/brave"],
    ]);
  });

  test("finds Snap, Flatpak and XDG profiles; the one in use wins over a leftover", () => {
    const h = home(
      ".mozilla/firefox/old.default/cookies.sqlite",
      "snap/firefox/common/.mozilla/firefox/new.default/cookies.sqlite",
      ".var/app/com.google.Chrome/config/google-chrome/Default/Cookies",
      ".config/zen/a.default/cookies.sqlite",
    );
    const o = { env: {}, home: h, platform: "linux" as const };
    const roots = Object.fromEntries(
      detectBrowsers({ ...o, which: () => null }).map((b) => [b.name, b.profileRoot]),
    );
    expect(roots).toEqual({
      firefox: `${h}/snap/firefox/common/.mozilla/firefox`,
      chrome: `${h}/.var/app/com.google.Chrome/config/google-chrome`,
      zen: `${h}/.config/zen`,
    });
    // yt-dlp only looks in Chrome's usual place by itself.
    expect(ytdlpBrowserSpecs({ browser: "chrome", ...o })[0]).toBe(`chrome:${roots.chrome}`);
    expect(ytdlpBrowserSpecs({ browser: "chrome", profile: "Work", ...o })[0]).toBe(
      `chrome:${roots.chrome}/Work`,
    );
  });

  test("chromium-family roots follow XDG_CONFIG_HOME", () => {
    const found = detectBrowsers({
      env: { XDG_CONFIG_HOME: "/cfg" },
      home: HOME,
      platform: "linux",
      which: () => null,
      lastUsed: (p) => (p === "/cfg/BraveSoftware/Brave-Browser" ? 1 : null),
    });
    expect(found.map((b) => [b.name, b.profileRoot])).toEqual([
      ["brave", "/cfg/BraveSoftware/Brave-Browser"],
    ]);
  });

  test("macOS: app bundles and Application Support", () => {
    const found = detectBrowsers({
      env: {},
      home: "/Users/u",
      platform: "darwin",
      which: () => null,
      exists: (p) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      lastUsed: (p) => (p === "/Users/u/Library/Application Support/Google/Chrome" ? 5 : null),
    });
    expect(found).toEqual([
      {
        name: "chrome",
        family: "chromium",
        executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        profileRoot: "/Users/u/Library/Application Support/Google/Chrome",
        usedAt: 5,
      },
    ]);
  });
});

describe("the default browser", () => {
  test.each<[string, BrowserName | null]>([
    ["firefox.desktop", "firefox"],
    ["firefox_firefox.desktop", "firefox"],
    ["org.mozilla.firefox.desktop", "firefox"],
    ["google-chrome.desktop", "chrome"],
    ["com.google.Chrome.desktop", "chrome"],
    ["org.chromium.Chromium.desktop", "chromium"],
    ["chromium_chromium.desktop", "chromium"],
    ["brave-browser.desktop", "brave"],
    ["com.microsoft.edgemac", "edge"],
    ["microsoft-edge.desktop", "edge"],
    ["com.microsoft.Edge.desktop", "edge"],
    ["vivaldi-stable.desktop", "vivaldi"],
    ["app.zen_browser.zen.desktop", "zen"],
    ["io.gitlab.librewolf-community.desktop", "librewolf"],
    ["helium.desktop", "helium"],
    ["com.apple.safari", null],
    ["org.gnome.Epiphany.desktop", null],
    ["", null],
  ])("%s", (id, name) => {
    expect(browserFromId(id)).toBe(name);
  });

  test("Linux asks xdg-settings, then xdg-mime", async () => {
    const asked: string[] = [];
    const read = async (argv: string[]) => {
      asked.push(argv[0]!);
      return argv[0] === "xdg-mime" ? "brave-browser.desktop" : null;
    };
    expect(await defaultBrowser({ env: {}, home: HOME, platform: "linux", read })).toBe("brave");
    expect(asked).toEqual(["xdg-settings", "xdg-mime"]);
  });

  test("macOS reads who opens https; Safari and an unreadable answer are no browser wv can use", async () => {
    const ask = (json: string | null) =>
      defaultBrowser({ env: {}, home: HOME, platform: "darwin", read: async () => json });
    const handlers = (id: string) =>
      JSON.stringify({
        LSHandlers: [
          { LSHandlerContentType: "public.html", LSHandlerRoleAll: "com.apple.safari" },
          { LSHandlerURLScheme: "https", LSHandlerRoleAll: id },
        ],
      });
    expect(await ask(handlers("org.mozilla.firefox"))).toBe("firefox");
    expect(await ask(handlers("com.apple.safari"))).toBeNull();
    expect(await ask("not json")).toBeNull();
    expect(await ask(null)).toBeNull();
  });
});

describe("importBrowsers", () => {
  const choose = (files: string[], usual: string | null) =>
    importBrowsers({
      env: {},
      home: home(...files),
      platform: "linux",
      which: () => null,
      read: async () => usual,
    });
  const FIREFOX = ".mozilla/firefox/x.default/cookies.sqlite";
  const CHROME = ".config/google-chrome/Default/Cookies";
  const HELIUM = ".config/net.imput.helium/Default/Cookies";

  test("prefers the default browser, whichever was used last", async () => {
    expect(await choose([FIREFOX, HELIUM, CHROME], "firefox.desktop")).toEqual({
      preferred: "firefox",
      found: ["chrome", "helium", "firefox"],
    });
  });

  test("prefers none when the default is unknown or has no cookies here, unless there's only one", async () => {
    expect(await choose([FIREFOX, CHROME], null)).toEqual({
      preferred: null,
      found: ["chrome", "firefox"],
    });
    expect((await choose([FIREFOX, CHROME], "helium.desktop")).preferred).toBeNull();
    expect(await choose([FIREFOX], null)).toEqual({ preferred: "firefox", found: ["firefox"] });
    expect(await choose([], "firefox.desktop")).toEqual({ preferred: null, found: [] });
  });
});
