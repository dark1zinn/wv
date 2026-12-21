import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { StreamService } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import { type Cookie, formatNetscapeJar, parseNetscapeJar } from "../../../src/tools/cookies.ts";
import type { ResolveOptions, ResolvedStream } from "../../../src/tools/ytdlp.ts";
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
    onCookiesRotated: (c) => void o.rotated?.push(c),
    now: () => NOW,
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
      if (o.fail) throw new Error("yt-dlp failed");
      return {
        url: "https://gv/x",
        headers: {},
        expiresAt: NOW + 3_600_000,
        format: {},
        formatId: "251",
        durationMs: null,
        availableAt: NOW + (o.availableIn ?? 0),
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
