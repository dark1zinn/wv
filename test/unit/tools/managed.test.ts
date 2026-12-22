import { afterAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureTool,
  installTool,
  type ManagedDeps,
  type ManagedEntry,
  ManagedToolError,
  QJS_PIN,
  readManifest,
  updateTool,
  ytdlpAsset,
} from "../../../src/tools/managed.ts";

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const script = (out: string) => `#!/bin/sh\necho "${out}"\n`;

const YTDLP_TAG = "2026.01.01";
const YTDLP_BIN = script(YTDLP_TAG);
const RELEASE_ASSETS = [
  "yt-dlp_linux",
  "yt-dlp_linux_aarch64",
  "yt-dlp_musllinux",
  "yt-dlp_musllinux_aarch64",
  "yt-dlp_macos",
  "SHA2-256SUMS",
];
const RELEASE_URL = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const ytUrl = (file: string) =>
  `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_TAG}/${file}`;

/** Test-only qjs asset key (`linux-test`), so the real pinned checksums stay untouched. */
const QJS_BIN = script(`QuickJS-ng version ${QJS_PIN.version}`);
QJS_PIN.assets["linux-test"] = { file: "qjs-linux-test", sha256: sha(QJS_BIN) };
afterAll(() => {
  delete QJS_PIN.assets["linux-test"];
});
const qjsUrl = () =>
  `https://github.com/quickjs-ng/quickjs/releases/download/v${QJS_PIN.version}/qjs-linux-test`;

interface FakeNet {
  fetch: typeof fetch;
  calls: string[];
}

/** Serves `routes` (URL → body); a JSON-able object becomes a JSON response; unknown URLs 404. */
function fakeNet(routes: Record<string, string | object>): FakeNet {
  const calls: string[] = [];
  const fn = async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const body = routes[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return typeof body === "string" ? new Response(body) : Response.json(body);
  };
  return { fetch: fn as unknown as typeof fetch, calls };
}

function ytdlpRoutes(sums: Record<string, string> = {}): Record<string, string | object> {
  const lines = RELEASE_ASSETS.filter((a) => a !== "SHA2-256SUMS")
    .map((a) => `${sums[a] ?? sha(YTDLP_BIN)}  ${a}`)
    .join("\n");
  return {
    [RELEASE_URL]: { tag_name: YTDLP_TAG, assets: RELEASE_ASSETS.map((name) => ({ name })) },
    [ytUrl("SHA2-256SUMS")]: `${lines}\n`,
    ...Object.fromEntries(
      RELEASE_ASSETS.filter((a) => a !== "SHA2-256SUMS").map((a) => [ytUrl(a), YTDLP_BIN]),
    ),
  };
}

function deps(net: FakeNet, over: Partial<ManagedDeps> = {}): ManagedDeps {
  return {
    binDir: join(mkdtempSync(join(tmpdir(), "wv-managed-")), "bin"),
    platform: "linux",
    arch: "x64",
    musl: false,
    fetch: net.fetch,
    now: () => 1234,
    ...over,
  };
}

async function runBin(path: string, ...args: string[]): Promise<string> {
  const p = Bun.spawn([path, ...args], { stdout: "pipe" });
  return (await new Response(p.stdout).text()).trim();
}

describe("ytdlpAsset", () => {
  test("picks the standalone build per platform, libc and arch", () => {
    expect(ytdlpAsset({ platform: "linux", arch: "x64", musl: false })).toBe("yt-dlp_linux");
    expect(ytdlpAsset({ platform: "linux", arch: "arm64", musl: false })).toBe(
      "yt-dlp_linux_aarch64",
    );
    expect(ytdlpAsset({ platform: "linux", arch: "x64", musl: true })).toBe("yt-dlp_musllinux");
    expect(ytdlpAsset({ platform: "linux", arch: "arm64", musl: true })).toBe(
      "yt-dlp_musllinux_aarch64",
    );
    expect(ytdlpAsset({ platform: "darwin", arch: "arm64", musl: true })).toBe("yt-dlp_macos");
    expect(() => ytdlpAsset({ platform: "linux", arch: "riscv64", musl: false })).toThrow(
      ManagedToolError,
    );
  });
});

describe("installTool", () => {
  test("yt-dlp: latest release, verified against SHA2-256SUMS, 0755 + manifest", async () => {
    const net = fakeNet(ytdlpRoutes());
    const d = deps(net);
    const e = await installTool("yt-dlp", d);
    expect(e).toMatchObject({
      name: "yt-dlp",
      version: YTDLP_TAG,
      sha256: sha(YTDLP_BIN),
      source: ytUrl("yt-dlp_linux"),
      installedAt: 1234,
      path: join(d.binDir, "yt-dlp"),
    });
    expect(statSync(e.path).mode & 0o777).toBe(0o755);
    expect(statSync(d.binDir).mode & 0o777).toBe(0o700);
    expect(await runBin(e.path)).toBe(YTDLP_TAG);
    const { path: _, ...entry } = e;
    expect(readManifest(d.binDir)).toEqual([entry]);
    expect(readdirSync(d.binDir).sort()).toEqual(["manifest.json", "yt-dlp"]);
  });

  test("yt-dlp on musl arm64 downloads the musllinux aarch64 asset", async () => {
    const net = fakeNet(ytdlpRoutes());
    const e = await installTool("yt-dlp", deps(net, { arch: "arm64", musl: true }));
    expect(e.source).toBe(ytUrl("yt-dlp_musllinux_aarch64"));
    expect(net.calls).toContain(ytUrl("yt-dlp_musllinux_aarch64"));
  });

  test("checksum mismatch leaves neither the binary nor a partial file", async () => {
    const net = fakeNet(ytdlpRoutes({ "yt-dlp_linux": sha("something else") }));
    const d = deps(net);
    const err = await installTool("yt-dlp", d).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManagedToolError);
    expect((err as ManagedToolError).kind).toBe("checksum");
    expect(readdirSync(d.binDir)).toEqual([]);
    expect(readManifest(d.binDir)).toEqual([]);
  });

  test("qjs: pinned asset is verified against the pinned SHA-256", async () => {
    const net = fakeNet({ [qjsUrl()]: "tampered" });
    const d = deps(net, { arch: "test" });
    await expect(installTool("qjs", d)).rejects.toMatchObject({ kind: "checksum" });
  });

  test("unsupported platform fails before any download", async () => {
    const net = fakeNet({});
    const err = await installTool("qjs", deps(net, { platform: "win32" })).catch((e) => e);
    expect(err).toMatchObject({ kind: "unsupported-platform" });
    const err2 = await installTool("yt-dlp", deps(net, { platform: "freebsd" })).catch((e) => e);
    expect(err2).toMatchObject({ kind: "unsupported-platform" });
    expect(net.calls).toEqual([]);
  });

  test("HTTP errors are network errors", async () => {
    const net = fakeNet({});
    await expect(installTool("yt-dlp", deps(net))).rejects.toMatchObject({ kind: "network" });
  });
});

describe("ensureTool", () => {
  test("concurrent callers share one download; an installed tool isn't refetched", async () => {
    const net = fakeNet({ [qjsUrl()]: QJS_BIN });
    const d = deps(net, { arch: "test" });
    const paths = await Promise.all([
      ensureTool("qjs", d),
      ensureTool("qjs", d),
      ensureTool("qjs", d),
    ]);
    expect(new Set(paths)).toEqual(new Set([join(d.binDir, "qjs")]));
    expect(net.calls).toEqual([qjsUrl()]);
    expect(await ensureTool("qjs", d)).toBe(join(d.binDir, "qjs"));
    expect(net.calls).toHaveLength(1);
    expect(await runBin(paths[0]!, "--help")).toBe(`QuickJS-ng version ${QJS_PIN.version}`);
  });
});

test("an installed tool can be run at once, even while something still has the file open", async () => {
  const d = deps(fakeNet({}), { arch: "test" });
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const bytes = new TextEncoder().encode(QJS_BIN);
  const opened = async () => {
    for (;;) {
      const partial =
        existsSync(d.binDir) && readdirSync(d.binDir).find((f) => f.includes("partial"));
      if (partial) return openSync(join(d.binDir, partial), "r+");
      await Bun.sleep(1);
    }
  };
  // Hold the download open for writing past its end, as a child started meanwhile does until it runs its own program.
  d.fetch = (async () =>
    new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(bytes.slice(0, 10));
          const fd = await opened();
          c.enqueue(bytes.slice(10));
          c.close();
          setTimeout(() => {
            closeSync(fd);
            release();
          }, 150);
        },
      }),
    )) as unknown as typeof fetch;
  const path = await ensureTool("qjs", d);
  expect(await runBin(path, "--help")).toBe(`QuickJS-ng version ${QJS_PIN.version}`);
  await released;
});

describe("updateTool", () => {
  test("qjs reinstalls when the manifest version differs from the pin", async () => {
    const net = fakeNet({ [qjsUrl()]: QJS_BIN });
    const d = deps(net, { arch: "test" });
    mkdirSync(d.binDir, { recursive: true });
    writeFileSync(join(d.binDir, "qjs"), script("QuickJS-ng version 0.17.0"), { mode: 0o755 });
    const old: ManagedEntry = {
      name: "qjs",
      version: "0.17.0",
      sha256: "x",
      source: "s",
      installedAt: 1,
    };
    writeFileSync(join(d.binDir, "manifest.json"), JSON.stringify([old]));

    expect(await updateTool("qjs", d)).toEqual({
      from: "0.17.0",
      to: QJS_PIN.version,
      changed: true,
    });
    expect(readManifest(d.binDir)[0]?.version).toBe(QJS_PIN.version);
    expect(await runBin(join(d.binDir, "qjs"))).toBe(`QuickJS-ng version ${QJS_PIN.version}`);

    expect(await updateTool("qjs", d)).toEqual({
      from: QJS_PIN.version,
      to: QJS_PIN.version,
      changed: false,
    });
    expect(net.calls).toHaveLength(1);
  });

  test("yt-dlp runs -U --update-to <channel> and records the new version", async () => {
    const net = fakeNet(ytdlpRoutes());
    const d = deps(net);
    mkdirSync(d.binDir, { recursive: true });
    const path = join(d.binDir, "yt-dlp");
    const next = script("2026.02.02");
    // Fake self-update: on `-U --update-to nightly` replace itself with a newer build.
    writeFileSync(
      path,
      `#!/bin/sh\nif [ "$1" = "-U" ] && [ "$3" = "nightly" ]; then printf '%s' '${next}' > "$0.new"; chmod 755 "$0.new"; mv "$0.new" "$0"; exit 0; fi\necho ${YTDLP_TAG}\n`,
      { mode: 0o755 },
    );
    const old: ManagedEntry = {
      name: "yt-dlp",
      version: YTDLP_TAG,
      sha256: "x",
      source: "s",
      installedAt: 1,
    };
    writeFileSync(join(d.binDir, "manifest.json"), JSON.stringify([old]));

    expect(await updateTool("yt-dlp", { ...d, channel: "stable" })).toEqual({
      from: YTDLP_TAG,
      to: YTDLP_TAG,
      changed: false,
    });
    expect(await updateTool("yt-dlp", { ...d, channel: "nightly" })).toEqual({
      from: YTDLP_TAG,
      to: "2026.02.02",
      changed: true,
    });
    expect(readManifest(d.binDir)).toEqual([
      {
        name: "yt-dlp",
        version: "2026.02.02",
        sha256: sha(next),
        source: "nightly",
        installedAt: 1234,
      },
    ]);
    expect(net.calls).toEqual([]);
  });

  test("yt-dlp missing from binDir is installed", async () => {
    const net = fakeNet(ytdlpRoutes());
    expect(await updateTool("yt-dlp", deps(net))).toEqual({
      from: null,
      to: YTDLP_TAG,
      changed: true,
    });
  });
});

test("readManifest returns [] for missing or corrupt manifests", () => {
  const dir = mkdtempSync(join(tmpdir(), "wv-manifest-"));
  expect(readManifest(dir)).toEqual([]);
  writeFileSync(join(dir, "manifest.json"), "{not json");
  expect(readManifest(dir)).toEqual([]);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify([{ name: "deno" }]));
  expect(readManifest(dir)).toEqual([]);
  expect(readFileSync(join(dir, "manifest.json"), "utf8")).toContain("deno");
});

test.if(process.env.WV_NET_TESTS === "1")(
  "live: installs the pinned quickjs-ng and runs it",
  async () => {
    const d: ManagedDeps = {
      binDir: join(mkdtempSync(join(tmpdir(), "wv-managed-live-")), "bin"),
      platform: process.platform,
      arch: process.arch,
      fetch,
    };
    const path = await ensureTool("qjs", d);
    const p = Bun.spawn([path, "--help"], { stdout: "pipe", stderr: "pipe" });
    const out = `${await new Response(p.stdout).text()}${await new Response(p.stderr).text()}`;
    await p.exited;
    expect(out).toContain(`QuickJS-ng version ${QJS_PIN.version}`);
  },
  60_000,
);
