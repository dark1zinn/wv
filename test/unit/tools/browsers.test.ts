import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  browserLabel,
  defaultBrowserId,
  detectBrowsers,
  findProfiles,
  importBrowsers,
  matchBrowser,
} from "../../../src/tools/browsers.ts";

const HOME = "/home/u";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const BROWSER_STATE = '{"profile":{"info_cache":{"Default":{"name":"Me"}}}}';
let clock = 1000;

function file(home: string, path: string, text = "") {
  const f = join(home, path);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
  utimesSync(f, clock, clock);
}

/**
 * A home directory with these browser folders, each used a minute after the one before: `*.ini` marks one based on
 * Firefox, the others are based on Chromium.
 */
function home(...folders: ["firefox" | "chromium", string][]): string {
  const dir = mkdtempSync(join(tmpdir(), "wv-browsers-"));
  dirs.push(dir);
  for (const [base, folder] of folders) {
    clock += 60;
    if (base === "firefox") {
      file(dir, `${folder}/profiles.ini`);
      file(dir, `${folder}/x.default/cookies.sqlite`);
    } else {
      file(dir, `${folder}/Local State`, BROWSER_STATE);
      file(dir, `${folder}/Default/Cookies`);
    }
  }
  return dir;
}

const roots = (h: string, env = {}, platform: NodeJS.Platform = "linux") =>
  Object.fromEntries(
    [...findProfiles({ env, home: h, platform })].map(([n, b]) => [n, b.root.replace(`${h}/`, "")]),
  );

describe("findProfiles", () => {
  test("any browser based on Firefox or Chromium, known to wv or not", () => {
    const folders = {
      firefox: ".mozilla/firefox",
      zen: ".zen",
      floorp: ".floorp",
      waterfox: ".waterfox",
      librewolf: ".config/librewolf/librewolf",
      chrome: ".config/google-chrome",
      "google-chrome-beta": ".config/google-chrome-beta",
      brave: ".config/BraveSoftware/Brave-Browser",
      helium: ".config/net.imput.helium",
      thorium: ".config/thorium",
    };
    const h = home(
      ...Object.values(folders).map((f, i): ["firefox" | "chromium", string] => [
        i < 5 ? "firefox" : "chromium",
        f,
      ]),
    );
    expect(roots(h)).toEqual(folders);
    expect(browserLabel("zen")).toBe("Zen");
    expect(browserLabel("google-chrome-beta")).toBe("Google Chrome Beta");
  });

  test("Flatpak, Snap and XDG_CONFIG_HOME; the one in use wins over a leftover", () => {
    const h = home(
      ["firefox", ".mozilla/firefox"],
      ["firefox", "snap/firefox/common/.mozilla/firefox"],
      ["chromium", "snap/chromium/common/chromium"],
      ["firefox", ".var/app/app.zen_browser.zen/.zen"],
      ["firefox", ".var/app/one.ablaze.floorp/config/floorp"],
      ["chromium", ".var/app/com.google.Chrome/config/google-chrome"],
      ["chromium", "cfg/vivaldi"],
    );
    expect(roots(h, { XDG_CONFIG_HOME: join(h, "cfg") })).toEqual({
      firefox: "snap/firefox/common/.mozilla/firefox",
      chromium: "snap/chromium/common/chromium",
      zen: ".var/app/app.zen_browser.zen/.zen",
      floorp: ".var/app/one.ablaze.floorp/config/floorp",
      chrome: ".var/app/com.google.Chrome/config/google-chrome",
      vivaldi: "cfg/vivaldi",
    });
  });

  test("follows a linked folder, and sees what a running Firefox hasn't written back yet", () => {
    const h = home(["firefox", "dotfiles/zen"], ["firefox", ".mozilla/firefox"]);
    symlinkSync(join(h, "dotfiles/zen"), join(h, ".zen"));
    clock += 60;
    file(h, "dotfiles/zen/x.default/cookies.sqlite-wal");
    const found = findProfiles({ env: {}, home: h, platform: "linux" });
    expect(found.get("zen")!.usedAt).toBeGreaterThan(found.get("firefox")!.usedAt);
  });

  test("not Electron apps, Thunderbird, browsers never used, or Chromium's own leftovers", () => {
    const h = home(["firefox", ".thunderbird"], ["chromium", ".config/x/scoped_dirAb12"]);
    file(h, ".thunderbird/x.default/abook.sqlite");
    file(h, ".config/discord/Local State", '{"os_crypt":{"audit_enabled":true}}');
    file(h, ".config/discord/Cookies");
    file(h, ".config/broken/Local State", "{");
    file(h, ".config/broken/Default/Cookies");
    file(h, ".config/chromium/Local State", BROWSER_STATE);
    expect(roots(h)).toEqual({});
  });

  test("macOS: Application Support", () => {
    const base = "Library/Application Support";
    const h = home(
      ["firefox", `${base}/zen`],
      ["chromium", `${base}/Google/Chrome`],
      ["chromium", `${base}/Microsoft Edge`],
      ["chromium", `${base}/Arc/User Data`],
      ["chromium", `${base}/com.operasoftware.Opera`],
    );
    file(h, `${base}/Firefox/profiles.ini`);
    file(h, `${base}/Firefox/Profiles/x.default/cookies.sqlite`);
    expect(roots(h, {}, "darwin")).toEqual({
      firefox: `${base}/Firefox`,
      zen: `${base}/zen`,
      chrome: `${base}/Google/Chrome`,
      edge: `${base}/Microsoft Edge`,
      arc: `${base}/Arc/User Data`,
      opera: `${base}/com.operasoftware.Opera`,
    });
  });
});

describe("detectBrowsers", () => {
  test("lists profiles and programs, the most recently used first", () => {
    const h = home(["chromium", ".config/thorium"], ["firefox", ".zen"]);
    const found = detectBrowsers({
      env: {},
      home: h,
      platform: "linux",
      which: (c) => (c === "brave" || c === "thorium" ? `/usr/bin/${c}` : null),
    });
    expect(found.map((b) => [b.name, b.family, b.executable, b.profileRoot])).toEqual([
      ["zen", "firefox", null, `${h}/.zen`],
      ["thorium", "chromium", "/usr/bin/thorium", `${h}/.config/thorium`],
      ["brave", "chromium", "/usr/bin/brave", null],
    ]);
  });

  test("macOS app bundles", () => {
    const app = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const found = detectBrowsers({
      env: {},
      home: home(),
      platform: "darwin",
      which: () => null,
      exists: (p) => p === app,
    });
    expect(found.map((b) => [b.name, b.executable])).toEqual([["chrome", app]]);
  });
});

describe("the default browser", () => {
  const NAMES = [
    ...["chrome", "chromium", "google-chrome-beta", "brave", "edge", "vivaldi", "firefox"],
    ...["zen", "librewolf", "helium", "floorp", "opera"],
  ];
  test.each<[string, string | null]>([
    ["firefox.desktop", "firefox"],
    ["firefox_firefox.desktop", "firefox"],
    ["org.mozilla.firefox.desktop", "firefox"],
    ["userapp-Zen-A1B2C3.desktop", "zen"],
    ["zen-beta.desktop", "zen"],
    ["app.zen_browser.zen.desktop", "zen"],
    ["one.ablaze.floorp.desktop", "floorp"],
    ["com.opera.Opera.desktop", "opera"],
    ["google-chrome.desktop", "chrome"],
    ["google-chrome-beta.desktop", "google-chrome-beta"],
    ["com.google.Chrome.desktop", "chrome"],
    ["org.chromium.Chromium.desktop", "chromium"],
    ["chromium_chromium.desktop", "chromium"],
    ["brave-browser.desktop", "brave"],
    ["com.microsoft.edgemac", "edge"],
    ["microsoft-edge.desktop", "edge"],
    ["vivaldi-stable.desktop", "vivaldi"],
    ["io.gitlab.librewolf-community.desktop", "librewolf"],
    ["helium.desktop", "helium"],
    ["net.imput.helium", "helium"],
    ["com.apple.safari", null],
    ["org.gnome.Epiphany.desktop", null],
    ["", null],
  ])("%s", (id, name) => {
    expect(matchBrowser(id, NAMES)).toBe(name);
  });

  test("Linux asks xdg-settings, then xdg-mime", async () => {
    const asked: string[] = [];
    const read = async (argv: string[]) => {
      asked.push(argv[0]!);
      return argv[0] === "xdg-mime" ? "zen.desktop" : null;
    };
    expect(await defaultBrowserId({ env: {}, home: HOME, platform: "linux", read })).toBe(
      "zen.desktop",
    );
    expect(asked).toEqual(["xdg-settings", "xdg-mime"]);
  });

  test("macOS reads who opens https", async () => {
    const ask = (json: string | null) =>
      defaultBrowserId({ env: {}, home: HOME, platform: "darwin", read: async () => json });
    const handlers = JSON.stringify({
      LSHandlers: [
        { LSHandlerContentType: "public.html", LSHandlerRoleAll: "com.apple.safari" },
        { LSHandlerURLScheme: "https", LSHandlerRoleAll: "org.mozilla.firefox" },
      ],
    });
    expect(await ask(handlers)).toBe("org.mozilla.firefox");
    expect(await ask("not json")).toBeNull();
    expect(await ask(null)).toBeNull();
  });
});

describe("importBrowsers", () => {
  const choose = (h: string, usual: string | null) =>
    importBrowsers({ env: {}, home: h, platform: "linux", read: async () => usual });

  test("prefers the default browser, whichever was used last", async () => {
    const h = home(
      ["firefox", ".zen"],
      ["chromium", ".config/net.imput.helium"],
      ["chromium", ".config/google-chrome"],
    );
    expect(await choose(h, "zen-beta.desktop")).toEqual({
      preferred: "zen",
      found: ["chrome", "helium", "zen"],
    });
  });

  test("prefers none when the default is unknown or has no cookies here, unless there's only one", async () => {
    const h = home(["firefox", ".mozilla/firefox"], ["chromium", ".config/google-chrome"]);
    expect(await choose(h, null)).toEqual({ preferred: null, found: ["chrome", "firefox"] });
    expect((await choose(h, "helium.desktop")).preferred).toBeNull();
    expect(await choose(home(["firefox", ".zen"]), null)).toEqual({
      preferred: "zen",
      found: ["zen"],
    });
    expect(await choose(home(), "firefox.desktop")).toEqual({ preferred: null, found: [] });
  });
});
