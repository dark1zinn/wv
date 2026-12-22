import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { StreamService, type StreamServiceOptions } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import { type Cookie, formatNetscapeJar, parseNetscapeJar } from "../../../src/tools/cookies.ts";
import { DirectStreamError } from "../../../src/providers/ytmusic/stream.ts";
import { type ResolveOptions, type ResolvedStream, YtdlpError } from "../../../src/tools/ytdlp.ts";
import { fakeToolEnv } from "../../fakes/tools.ts";

const NOW = 1_800_000_000_000;
const runtimeDir = mkdtempSync(join(tmpdir(), "wv-streams-test-"));
afterAll(() => rmSync(runtimeDir, { recursive: true, force: true }));

/** What a resolve saw of its cookie jar while yt-dlp "ran". */
interface JarSeen {
  path: string;
  mode: number;
  text: string;
}

function service(
  bins: Record<string, string>,
  runs: ResolveOptions[],
  o: {
    availableIn?: number;
    jars?: JarSeen[];
    fail?: boolean;
    /** yt-dlp "saves" the jar with this cookie value changed, as when YouTube rotates a session cookie. */
    rotate?: { name: string; value: string };
    rotated?: Cookie[][];
    /** The direct way; off unless a test is about it. */
    direct?: (videoId: string) => Promise<ResolvedStream>;
    account?: "premium" | "free" | "signed-out";
    onSignedOut?: () => void;
    now?: () => number;
    network?: StreamServiceOptions["network"];
    health?: StreamServiceOptions["health"];
    error?: Error;
  } = {},
) {
  const sleeps: number[] = [];
  const s = new StreamService({
    db: openDb(":memory:", { log: nullLogger }),
    log: nullLogger,
    ytdlp: defaultConfig.ytdlp,
    toolEnv: fakeToolEnv(bins),
    // No network in tests: a missing quickjs-ng can't be installed.
    managed: {
      binDir: "/data/bin",
      platform: "linux",
      arch: "x64",
      fetch: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    },
    selfPath: "/usr/bin/wv",
    runtimeDir,
    direct: o.direct ? { resolve: o.direct } : null,
    accountCheckDelayMs: 0,
    ...(o.onSignedOut ? { onSignedOut: o.onSignedOut } : {}),
    network: o.network ?? null,
    ...(o.health ? { health: o.health } : {}),
    onCookiesRotated: (c) => void o.rotated?.push(c),
    now: o.now ?? (() => NOW),
    sleep: async (ms) => void sleeps.push(ms),
    run: async (r): Promise<ResolvedStream> => {
      runs.push(r);
      if (r.cookiesFile) {
        o.jars?.push({
          path: r.cookiesFile,
          mode: statSync(r.cookiesFile).mode & 0o777,
          text: readFileSync(r.cookiesFile, "utf8"),
        });
        const rot = o.rotate;
        if (rot) {
          const jar = parseNetscapeJar(readFileSync(r.cookiesFile, "utf8")).map((c) =>
            c.name === rot.name ? { ...c, value: rot.value } : c,
          );
          writeFileSync(r.cookiesFile, formatNetscapeJar(jar));
        }
      }
      if (o.error) throw o.error;
      if (o.fail) throw new Error("yt-dlp failed");
      return {
        url: "https://gv/x",
        headers: {},
        expiresAt: NOW + 3_600_000,
        format: {},
        formatId: "251",
        durationMs: null,
        availableAt: NOW + (o.availableIn ?? 0),
        ...(r.cookiesFile ? { account: o.account ?? "free" } : {}),
      };
    },
  });
  return { s, sleeps };
}

const YTDLP = { "/usr/bin/yt-dlp": "2026.12.12" };

describe("StreamService", () => {
  test("uses Node ≥ 22 as yt-dlp's JS runtime", async () => {
    const runs: ResolveOptions[] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs);
    await s.resolve("abc");
    expect(runs[0]).toMatchObject({
      bin: "/usr/bin/yt-dlp",
      videoId: "abc",
      runtime: { kind: "node", path: "/usr/bin/node" },
    });
  });

  test("waits until the URL is available before handing it out", async () => {
    const runs: ResolveOptions[] = [];
    const { s, sleeps } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs, {
      availableIn: 3000,
    });
    await s.resolve("abc");
    expect(sleeps).toEqual([3000]);
  });

  test("still resolves (degraded) when no runtime exists and quickjs-ng can't be installed", async () => {
    const runs: ResolveOptions[] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v18.0.0" }, runs);
    await s.resolve("abc");
    expect(runs[0]?.runtime).toEqual({ kind: "none" });
  });

  test("passes a 0600 cookie jar while cookies are set, deleted after each resolve", async () => {
    const runs: ResolveOptions[] = [];
    const jars: JarSeen[] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs, { jars });
    const sapisid: Cookie = {
      name: "SAPISID",
      value: "fake-sapisid",
      domain: ".youtube.com",
      path: "/",
      expires: 0,
      secure: true,
      httpOnly: false,
    };
    s.setCookies([sapisid]);
    await s.resolve("abc");
    expect(runs[0]?.cookiesFile).toStartWith(`${runtimeDir}/`);
    expect(jars[0]?.mode).toBe(0o600);
    expect(jars[0]?.text).toContain("\tSAPISID\tfake-sapisid");
    expect(existsSync(jars[0]?.path ?? "")).toBe(false);

    s.setCookies(null);
    await s.resolve("abc");
    expect(runs[1]?.cookiesFile).toBeUndefined();
    expect(jars).toHaveLength(1);
  });

  test("cookies YouTube rotated during a resolve are kept and reported", async () => {
    const runs: ResolveOptions[] = [];
    const jars: JarSeen[] = [];
    const rotated: Cookie[][] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs, {
      jars,
      rotated,
      rotate: { name: "__Secure-3PSIDTS", value: "new-ts" },
    });
    const base = { domain: ".youtube.com", path: "/", expires: 0, secure: true, httpOnly: true };
    s.setCookies([
      { ...base, name: "SAPISID", value: "fake-sapisid" },
      { ...base, name: "__Secure-3PSIDTS", value: "old-ts" },
    ]);
    await s.resolve("abc");
    expect(rotated).toHaveLength(1);
    expect(rotated[0]?.find((c) => c.name === "__Secure-3PSIDTS")?.value).toBe("new-ts");
    expect(rotated[0]?.find((c) => c.name === "SAPISID")?.value).toBe("fake-sapisid");
    await s.resolve("abc");
    expect(jars[1]?.text).toContain("\t__Secure-3PSIDTS\tnew-ts");
  });

  test("the jar is deleted when the resolve fails", async () => {
    const runs: ResolveOptions[] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs, { fail: true });
    s.setCookies([
      {
        name: "SID",
        value: "x",
        domain: ".youtube.com",
        path: "/",
        expires: 0,
        secure: true,
        httpOnly: false,
      },
    ]);
    await expect(s.resolve("abc")).rejects.toThrow("yt-dlp failed");
    const jar = runs[0]?.cookiesFile ?? "";
    expect(jar).toStartWith(`${runtimeDir}/`);
    expect(existsSync(jar)).toBe(false);
  });

  test("binary() exposes the detected yt-dlp and runtime", async () => {
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, []);
    expect(await s.binary()).toEqual({
      bin: "/usr/bin/yt-dlp",
      runtime: expect.objectContaining({ kind: "node", path: "/usr/bin/node" }),
    });
  });

  test("missing yt-dlp is DEPENDENCY_MISSING with the doctor fix", async () => {
    const { s } = service({}, []);
    await expect(s.resolve("abc")).rejects.toMatchObject({
      code: RpcCode.DEPENDENCY_MISSING,
      data: { name: "yt-dlp", hint: "wv doctor --fix" },
    });
  });
});

describe("direct streams", () => {
  const BINS = { ...YTDLP, "/usr/bin/node": "v24.1.0" };
  const DIRECT: ResolvedStream = {
    url: "https://direct/x",
    headers: {},
    expiresAt: NOW + 3_600_000,
    format: { codec: "opus" },
    formatId: "251",
    durationMs: null,
    availableAt: NOW,
  };
  const COOKIES: Cookie[] = [
    {
      name: "SAPISID",
      value: "fake-sapisid",
      domain: ".youtube.com",
      path: "/",
      expires: 0,
      secure: true,
      httpOnly: false,
    },
  ];

  test("yt-dlp isn't run when the direct way works, and is when it doesn't or must not be used", async () => {
    const runs: ResolveOptions[] = [];
    let fail: DirectStreamError | null = null;
    const { s } = service(BINS, runs, {
      direct: async () => {
        if (fail) throw fail;
        return DIRECT;
      },
    });
    expect((await s.resolve("a")).url).toBe("https://direct/x");
    expect(runs).toHaveLength(0);
    // After a URL that failed to play.
    expect((await s.resolve("a", { thorough: true })).url).toBe("https://gv/x");
    fail = new DirectStreamError("video", "age limit");
    expect((await s.resolve("b")).url).toBe("https://gv/x");
    expect(runs.map((r) => r.videoId)).toEqual(["a", "b"]);
  });

  test("it is left alone for an hour after a bot check or three failures in a row, not for single videos", async () => {
    let now = NOW;
    let kind: "video" | "broken" | "bot-check" = "video";
    const asked: string[] = [];
    const { s } = service(BINS, [], {
      now: () => now,
      direct: async (id) => {
        asked.push(id);
        throw new DirectStreamError(kind, "no");
      },
    });
    for (let i = 0; i < 5; i++) await s.resolve("v");
    expect(asked).toHaveLength(5);
    kind = "broken";
    for (let i = 0; i < 5; i++) await s.resolve("v");
    expect(asked).toHaveLength(8);
    now += 61 * 60_000;
    kind = "bot-check";
    await s.resolve("v");
    await s.resolve("v");
    expect(asked).toHaveLength(9);
  });

  test("a Premium account is noticed in the background, then gets its better formats through yt-dlp", async () => {
    let now = NOW;
    const runs: ResolveOptions[] = [];
    let direct = 0;
    const { s } = service(BINS, runs, {
      account: "premium",
      now: () => now,
      direct: async () => {
        direct++;
        return DIRECT;
      },
    });
    s.setCookies(COOKIES);
    await s.resolve("a");
    await s.resolve("b");
    expect(direct).toBe(2);
    for (let i = 0; i < 100 && runs.length === 0; i++) await Bun.sleep(1);
    await Bun.sleep(5);
    // One lookup for both.
    expect(runs.map((r) => r.videoId)).toEqual(["a"]);
    await s.resolve("c");
    expect(direct).toBe(2);
    expect(runs.at(-1)).toMatchObject({ videoId: "c", cookiesFile: expect.any(String) });
    // Known for good, not just until the next check is due.
    now += 5 * 60 * 60_000;
    await s.resolve("d");
    expect(direct).toBe(2);
    // Another login: not known to have Premium.
    s.setCookies(COOKIES);
    await s.resolve("e");
    expect(direct).toBe(3);
    // Logged out: nothing to gain from yt-dlp any more.
    s.setCookies(null);
    await s.resolve("f");
    expect(direct).toBe(4);
    s.close();
  });

  test("an account without Premium keeps the direct way and is looked up once a day", async () => {
    let now = NOW;
    const runs: ResolveOptions[] = [];
    const { s } = service(BINS, runs, { now: () => now, direct: async () => DIRECT });
    s.setCookies(COOKIES);
    const lookups = async (n: number) => {
      for (let i = 0; i < 100 && runs.length < n; i++) await Bun.sleep(1);
      await Bun.sleep(5);
      return runs.length;
    };
    await s.resolve("a");
    expect(await lookups(1)).toBe(1);
    await s.resolve("b");
    expect(await lookups(2)).toBe(1);
    now += 25 * 60 * 60_000;
    expect((await s.resolve("c")).url).toBe("https://direct/x");
    expect(await lookups(2)).toBe(2);
    s.close();
  });

  test("a video yt-dlp breaks on counts against YouTube; a missing video, throttling or an outage doesn't", async () => {
    const seen: string[] = [];
    const health = {
      success: () => void seen.push("ok"),
      failure: (id: string) => {
        seen.push(id);
        return seen.length > 1;
      },
    };
    const run = (id: string, o: Parameters<typeof service>[2]) =>
      service(BINS, [], { health, ...o })
        .s.resolve(id)
        .then(() => null)
        .catch((e: YtdlpError) => e.kind);
    const net = (online: boolean) => ({
      online,
      suspect: async () => online,
      onChange: () => () => {},
    });
    expect(await run("extractor", { error: new YtdlpError("extractor", "Unable") })).toBe(
      "extractor",
    );
    // This one tells that it isn't about the video.
    expect(await run("format", { error: new YtdlpError("format", "x"), network: net(true) })).toBe(
      "broken",
    );
    expect(seen).toEqual(["extractor", "format"]);
    await run("outage", { error: new YtdlpError("extractor", "resolve"), network: net(false) });
    for (const kind of ["unavailable", "rate-limited", "bot-check", "timeout"] as const)
      await run(kind, { error: new YtdlpError(kind, "x") });
    expect(seen).toHaveLength(2);
    await run("fine", {});
    expect(seen.at(-1)).toBe("ok");
  });

  test("a signed-out login is reported once and its leftover cookies aren't kept", async () => {
    let reports = 0;
    const rotated: Cookie[][] = [];
    const runs: ResolveOptions[] = [];
    const { s } = service(BINS, runs, {
      account: "signed-out",
      onSignedOut: () => reports++,
      rotate: { name: "SAPISID", value: "leftover" },
      rotated,
    });
    s.setCookies(COOKIES);
    await Promise.all([s.resolve("a"), s.resolve("b")]);
    await s.resolve("c");
    expect(reports).toBe(1);
    expect(rotated).toEqual([]);
    // The login imported again gets its own report if it dies too.
    s.setCookies(structuredClone(COOKIES));
    await s.resolve("d");
    expect(reports).toBe(2);
  });
});
