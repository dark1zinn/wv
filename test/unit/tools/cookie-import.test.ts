import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { LoginError } from "../../../src/tools/browser-login.ts";
import { importBrowserCookies, ytdlpBrowserSpecs } from "../../../src/tools/cookie-import.ts";
import { COOKIE_TARGETS } from "../../../src/tools/cookies.ts";

const FAKE = join(import.meta.dir, "../../fakes/ytdlp-cookies.ts");
const target = COOKIE_TARGETS.ytmusic;
const HOME = "/home/u";

let root: string;
let runtimeDir: string;
let ytdlp: string;
let runLog: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wv-cimport-"));
  runtimeDir = join(root, "run");
  ytdlp = join(root, "yt-dlp");
  writeFileSync(ytdlp, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(ytdlp, 0o755);
  runLog = join(root, "runs.log");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function runs(): { spec: string; jarMode: number; dirMode: number; argv: string[] }[] {
  return readFileSync(runLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

function importFrom(mode: string) {
  return importBrowserCookies({
    target,
    browser: "helium",
    ytdlp,
    runtimeDir,
    env: {
      ...process.env,
      HOME,
      XDG_CONFIG_HOME: "",
      FAKE_YTDLP_LOG: runLog,
      FAKE_YTDLP_MODE: mode,
    },
    log: nullLogger,
    platform: "linux",
  });
}

async function loginError(p: Promise<unknown>): Promise<LoginError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LoginError) return e;
    throw e;
  }
  throw new Error("expected a LoginError");
}

describe("importBrowserCookies", () => {
  test("retries with gnomekeyring when cookies stay encrypted; keeps only the target's; leaves nothing behind", async () => {
    const cookies = await importFrom("ok");
    expect(cookies.map((c) => c.name).sort()).toEqual(
      ["HSID", "PREF", "SAPISID", "SID", "SSID", "__Secure-3PAPISID"].sort(),
    );
    expect(cookies.every((c) => c.domain === ".youtube.com")).toBe(true);
    const r = runs();
    expect(r.map((x) => x.spec)).toEqual([
      `chromium:${HOME}/.config/net.imput.helium/Default`,
      `chromium+gnomekeyring:${HOME}/.config/net.imput.helium/Default`,
    ]);
    for (const x of r) {
      expect(x.dirMode).toBe(0o700);
      expect(x.jarMode).toBe(0o600);
      // No URL: nothing goes over the network.
      expect(x.argv.some((a) => a.startsWith("http"))).toBe(false);
    }
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  test("a profile that isn't logged in is missing-cookies, without trying keyrings", async () => {
    const err = await loginError(importFrom("logged-out"));
    expect(err.code).toBe("missing-cookies");
    expect(err.message).toContain("SAPISID");
    expect(err.message).toContain("https://music.youtube.com/");
    expect(runs()).toHaveLength(1);
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  test("an unreadable profile is import-failed", async () => {
    const err = await loginError(importFrom("missing-profile"));
    expect(err.code).toBe("import-failed");
    expect(err.message).toContain("could not find chromium cookies database");
    expect(runs()).toHaveLength(1);
    expect(readdirSync(runtimeDir)).toEqual([]);
  });
});

describe("ytdlpBrowserSpecs", () => {
  const env = {};
  test("firefox forks read their root dir as firefox; no keyring variants", () => {
    expect(ytdlpBrowserSpecs({ browser: "zen", env, home: HOME, platform: "linux" })).toEqual([
      `firefox:${HOME}/.zen`,
    ]);
    expect(
      ytdlpBrowserSpecs({
        browser: "librewolf",
        profile: "x.default",
        env,
        home: HOME,
        platform: "linux",
      }),
    ).toEqual([`firefox:${HOME}/.librewolf/x.default`]);
  });

  test("yt-dlp browsers keep their name and optional profile; keyrings only on Linux", () => {
    expect(
      ytdlpBrowserSpecs({
        browser: "brave",
        profile: "Profile 1",
        env,
        home: HOME,
        platform: "linux",
      }),
    ).toEqual([
      "brave:Profile 1",
      "brave+gnomekeyring:Profile 1",
      "brave+kwallet6:Profile 1",
      "brave+kwallet:Profile 1",
    ]);
    expect(ytdlpBrowserSpecs({ browser: "chrome", env, home: HOME, platform: "darwin" })).toEqual([
      "chrome",
    ]);
  });
});
