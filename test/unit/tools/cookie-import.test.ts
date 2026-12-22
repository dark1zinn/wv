import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { LoginError } from "../../../src/tools/browser-login.ts";
import { importBrowserCookies, ytdlpBrowserSpecs } from "../../../src/tools/cookie-import.ts";
import { COOKIE_TARGETS } from "../../../src/tools/cookies.ts";

const FAKE = join(import.meta.dir, "../../fakes/ytdlp-cookies.ts");
const target = COOKIE_TARGETS.ytmusic;

let HOME: string;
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
  HOME = join(root, "home");
  file(".config/net.imput.helium/Local State", '{"profile":{"info_cache":{"Default":{}}}}');
  file(".config/net.imput.helium/Default/Cookies");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function file(path: string, text = "") {
  mkdirSync(dirname(join(HOME, path)), { recursive: true });
  writeFileSync(join(HOME, path), text);
}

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
      `chromium:${HOME}/.config/net.imput.helium`,
      `chromium+gnomekeyring:${HOME}/.config/net.imput.helium`,
    ]);
    for (const x of r) {
      expect(x.dirMode).toBe(0o700);
      expect(x.jarMode).toBe(0o600);
      // No URL: nothing goes over the network.
      expect(x.argv.some((a) => a.startsWith("http"))).toBe(false);
    }
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  test("reads a login a running Firefox-based browser hasn't written back yet, and leaves its files alone", async () => {
    file(".zen/profiles.ini");
    mkdirSync(join(HOME, ".zen/x.default"));
    const db = new Database(join(HOME, ".zen/x.default/cookies.sqlite"));
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE moz_cookies (name TEXT)");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const c of target.required) db.run("INSERT INTO moz_cookies VALUES (?)", [c]);
    const cookies = await importBrowserCookies({
      target,
      browser: "zen",
      ytdlp,
      runtimeDir,
      env: { HOME },
      log: nullLogger,
      platform: "linux",
      // Like yt-dlp: takes the database file and nothing next to it.
      spawn: async (argv) => {
        const at = (flag: string) => argv[argv.indexOf(flag) + 1]!;
        const alone = join(root, "alone.sqlite");
        const spec = at("--cookies-from-browser");
        copyFileSync(join(spec.replace("firefox:", ""), "cookies.sqlite"), alone);
        const seen = new Database(alone);
        const rows = seen.query<{ name: string }, []>("SELECT name FROM moz_cookies").all();
        seen.close();
        writeFileSync(
          at("--cookies"),
          ["# Netscape HTTP Cookie File", ""]
            .concat(rows.map((r) => `.youtube.com\tTRUE\t/\tTRUE\t1900000000\t${r.name}\tfake`))
            .join("\n"),
        );
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(cookies.map((c) => c.name).sort()).toEqual([...target.required].sort());
    expect(statSync(join(HOME, ".zen/x.default/cookies.sqlite-wal")).size).toBeGreaterThan(0);
    expect(readdirSync(runtimeDir)).toEqual([]);
    db.close();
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
  const specs = (browser: string, profile?: string, platform: NodeJS.Platform = "linux") =>
    ytdlpBrowserSpecs({ browser, env: {}, home: HOME, platform, ...(profile ? { profile } : {}) });
  const chromium = (dir: string) => {
    file(`${dir}/Local State`, '{"profile":{"info_cache":{"Default":{}}}}');
    file(`${dir}/Default/Cookies`);
  };

  test("anything based on Firefox is read as firefox, from its own folder; no keyring variants", () => {
    file(".floorp/profiles.ini");
    file(".floorp/x.default/cookies.sqlite");
    expect(specs("floorp")).toEqual([`firefox:${HOME}/.floorp`]);
    expect(specs("floorp", "x.default")).toEqual([`firefox:${HOME}/.floorp/x.default`]);
    expect(specs("zen", "/elsewhere/x.zen")).toEqual(["firefox:/elsewhere/x.zen"]);
  });

  test("Chromium-based ones try each keyring, unknown ones under Chromium's name and Chrome's", () => {
    chromium(".config/BraveSoftware/Brave-Browser");
    const brave = `${HOME}/.config/BraveSoftware/Brave-Browser`;
    expect(specs("brave")).toEqual([
      `brave:${brave}`,
      `brave+gnomekeyring:${brave}`,
      `brave+kwallet6:${brave}`,
      `brave+kwallet:${brave}`,
    ]);
    chromium(".config/thorium");
    expect(specs("thorium").filter((s) => !s.includes("+"))).toEqual([
      `chromium:${HOME}/.config/thorium`,
      `chrome:${HOME}/.config/thorium`,
    ]);
  });

  test("macOS has one keyring, and Firefox's profiles a folder further down", () => {
    chromium("Library/Application Support/Google/Chrome");
    expect(specs("chrome", undefined, "darwin")).toEqual([
      `chrome:${HOME}/Library/Application Support/Google/Chrome`,
    ]);
    file("Library/Application Support/Firefox/profiles.ini");
    file("Library/Application Support/Firefox/Profiles/x.default/cookies.sqlite");
    expect(specs("firefox", "x.default", "darwin")).toEqual([
      `firefox:${HOME}/Library/Application Support/Firefox/Profiles/x.default`,
    ]);
  });

  test("a browser or profile that isn't there says which browsers are", () => {
    expect(() => specs("zen")).toThrow("no Zen profile on this computer; browsers here: helium");
    expect(() => specs("helium", "Work")).toThrow("no profile Work in Helium");
  });
});
