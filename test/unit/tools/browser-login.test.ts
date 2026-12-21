import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import {
  browserLogin,
  LoginError,
  parseCdpCookies,
  parseDevToolsActivePort,
} from "../../../src/tools/browser-login.ts";
import { COOKIE_TARGETS } from "../../../src/tools/cookies.ts";

const FAKE = join(import.meta.dir, "../../fakes/cdp-browser.ts");
const target = COOKIE_TARGETS["spotify-web"];

let root: string;
let profiles: string;
let helium: string;
let cdpLog: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wv-blogin-"));
  profiles = join(root, "profiles");
  mkdirSync(profiles);
  helium = join(root, "helium");
  writeFileSync(helium, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(helium, 0o755);
  cdpLog = join(root, "cdp.log");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function login(
  env: Record<string, string>,
  extra: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  return browserLogin({
    target,
    env: { ...process.env, FAKE_CDP_LOG: cdpLog, ...env },
    log: nullLogger,
    tmpRoot: profiles,
    which: (c) => (c === "helium" ? helium : null),
    exists: () => false,
    ...extra,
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

describe("browserLogin", () => {
  test("polls until the required cookies appear, returns only the target's, closes and deletes the profile", async () => {
    const cookies = await login({ FAKE_CDP_READY_AFTER: "3" });
    expect(cookies.map((c) => c.name).sort()).toEqual(["sp_dc", "sp_key"]);
    expect(cookies.find((c) => c.name === "sp_dc")).toEqual({
      name: "sp_dc",
      value: "fake-sp_dc",
      domain: ".spotify.com",
      path: "/",
      expires: 1_900_000_000,
      secure: true,
      httpOnly: true,
    });
    expect(cookies.find((c) => c.name === "sp_key")?.expires).toBe(0);
    const methods = readFileSync(cdpLog, "utf8").trim().split("\n");
    expect(methods.filter((m) => m === "Storage.getCookies")).toHaveLength(3);
    expect(methods.at(-1)).toBe("Browser.close");
    expect(readdirSync(profiles)).toEqual([]);
  });

  test("times out when the login never completes, and still removes the profile", async () => {
    const err = await loginError(login({ FAKE_CDP_MODE: "never" }, { timeoutMs: 1500 }));
    expect(err.code).toBe("timeout");
    expect(readFileSync(cdpLog, "utf8")).toContain("Browser.close");
    expect(readdirSync(profiles)).toEqual([]);
  });

  test("a window closed before the login completes is browser-exited", async () => {
    const err = await loginError(login({ FAKE_CDP_MODE: "exit-early" }, { timeoutMs: 10_000 }));
    expect(err.code).toBe("browser-exited");
    expect(readdirSync(profiles)).toEqual([]);
  });

  test("a browser that dies at startup reports its own last error lines", async () => {
    const broken = join(root, "broken");
    writeFileSync(
      broken,
      `#!/bin/sh\necho '[1:1:ERROR:wayland_connection.cc:210] Failed to connect to Wayland display' >&2\necho '[1:1:ERROR:env.cc:262] The platform failed to initialize.  Exiting.' >&2\nexit 1\n`,
    );
    chmodSync(broken, 0o755);
    const err = await loginError(
      browserLogin({
        target,
        env: process.env,
        log: nullLogger,
        tmpRoot: profiles,
        which: (c) => (c === "helium" ? broken : null),
        exists: () => false,
        timeoutMs: 10_000,
      }),
    );
    expect(err.code).toBe("browser-exited");
    expect(err.message).toBe(
      "helium exited before the login window opened: Failed to connect to Wayland display; The platform failed to initialize.  Exiting.",
    );
    expect(readdirSync(profiles)).toEqual([]);
  });

  test("abort cancels", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 800);
    const err = await loginError(
      login({ FAKE_CDP_MODE: "never" }, { timeoutMs: 10_000, signal: ac.signal }),
    );
    expect(err.code).toBe("canceled");
    expect(readdirSync(profiles)).toEqual([]);
  });

  test("no chromium-family browser, or a firefox one asked for, is no-browser", async () => {
    const base = { target, env: {}, log: nullLogger, which: () => null, exists: () => false };
    expect((await loginError(browserLogin(base))).code).toBe("no-browser");
    expect((await loginError(browserLogin({ ...base, browser: "firefox" }))).code).toBe(
      "no-browser",
    );
  });
});

describe("CDP parsing", () => {
  test("DevToolsActivePort needs both port and path", () => {
    expect(parseDevToolsActivePort("9222\n/devtools/browser/abc\n")).toEqual({
      port: 9222,
      path: "/devtools/browser/abc",
    });
    expect(parseDevToolsActivePort("9222")).toBeNull();
    expect(parseDevToolsActivePort("")).toBeNull();
  });

  test("session cookies get expires 0", () => {
    const [c] = parseCdpCookies({
      cookies: [
        {
          name: "a",
          value: "b",
          domain: "x.com",
          path: "/",
          expires: -1,
          httpOnly: false,
          secure: false,
          session: true,
        },
      ],
    });
    expect(c?.expires).toBe(0);
  });
});
