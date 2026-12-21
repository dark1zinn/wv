import { describe, expect, test } from "bun:test";
import { detectBrowsers } from "../../../src/tools/browsers.ts";

const HOME = "/home/u";

describe("detectBrowsers", () => {
  test("finds binaries and profile roots, in login preference order", () => {
    const bins: Record<string, string> = {
      helium: "/etc/profiles/per-user/u/bin/helium",
      "google-chrome-stable": "/usr/bin/google-chrome-stable",
      firefox: "/usr/bin/firefox",
    };
    const dirs = new Set([
      `${HOME}/.config/net.imput.helium`,
      `${HOME}/.config/google-chrome`,
      `${HOME}/.config/chromium`,
      `${HOME}/.mozilla/firefox`,
      `${HOME}/.zen`,
    ]);
    const found = detectBrowsers({
      env: {},
      home: HOME,
      platform: "linux",
      which: (c) => bins[c] ?? null,
      exists: (p) => dirs.has(p),
    });
    expect(found).toEqual([
      {
        name: "helium",
        family: "chromium",
        executable: bins.helium!,
        profileRoot: `${HOME}/.config/net.imput.helium`,
      },
      {
        name: "chromium",
        family: "chromium",
        executable: null,
        profileRoot: `${HOME}/.config/chromium`,
      },
      {
        name: "chrome",
        family: "chromium",
        executable: "/usr/bin/google-chrome-stable",
        profileRoot: `${HOME}/.config/google-chrome`,
      },
      {
        name: "firefox",
        family: "firefox",
        executable: "/usr/bin/firefox",
        profileRoot: `${HOME}/.mozilla/firefox`,
      },
      { name: "zen", family: "firefox", executable: null, profileRoot: `${HOME}/.zen` },
    ]);
  });

  test("chromium-family roots follow XDG_CONFIG_HOME; firefox-family stay under HOME", () => {
    const found = detectBrowsers({
      env: { XDG_CONFIG_HOME: "/cfg" },
      home: HOME,
      platform: "linux",
      which: () => null,
      exists: (p) => p === "/cfg/BraveSoftware/Brave-Browser" || p === `${HOME}/.librewolf`,
    });
    expect(found.map((b) => [b.name, b.profileRoot])).toEqual([
      ["brave", "/cfg/BraveSoftware/Brave-Browser"],
      ["librewolf", `${HOME}/.librewolf`],
    ]);
  });

  test("macOS: app bundles and Application Support", () => {
    const found = detectBrowsers({
      env: {},
      home: "/Users/u",
      platform: "darwin",
      which: () => null,
      exists: (p) =>
        p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ||
        p === "/Users/u/Library/Application Support/Google/Chrome",
    });
    expect(found).toEqual([
      {
        name: "chrome",
        family: "chromium",
        executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        profileRoot: "/Users/u/Library/Application Support/Google/Chrome",
      },
    ]);
  });
});
