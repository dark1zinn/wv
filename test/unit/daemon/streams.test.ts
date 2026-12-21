import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { StreamService } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import type { ResolveOptions, ResolvedStream } from "../../../src/tools/ytdlp.ts";
import { fakeToolEnv } from "../../fakes/tools.ts";

const NOW = 1_800_000_000_000;

function service(bins: Record<string, string>, runs: ResolveOptions[], availableIn = 0) {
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
    now: () => NOW,
    sleep: async (ms) => void sleeps.push(ms),
    run: async (o): Promise<ResolvedStream> => {
      runs.push(o);
      return {
        url: "https://gv/x",
        headers: {},
        expiresAt: NOW + 3_600_000,
        format: {},
        formatId: "251",
        durationMs: null,
        availableAt: NOW + availableIn,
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
    const { s, sleeps } = service({ ...YTDLP, "/usr/bin/node": "v24.1.0" }, runs, 3000);
    await s.resolve("abc");
    expect(sleeps).toEqual([3000]);
  });

  test("still resolves (degraded) when no runtime exists and quickjs-ng can't be installed", async () => {
    const runs: ResolveOptions[] = [];
    const { s } = service({ ...YTDLP, "/usr/bin/node": "v18.0.0" }, runs);
    await s.resolve("abc");
    expect(runs[0]?.runtime).toEqual({ kind: "none" });
  });

  test("missing yt-dlp is DEPENDENCY_MISSING with the doctor fix", async () => {
    const { s } = service({}, []);
    await expect(s.resolve("abc")).rejects.toMatchObject({
      code: RpcCode.DEPENDENCY_MISSING,
      data: { name: "yt-dlp", hint: "wv doctor --fix" },
    });
  });
});
