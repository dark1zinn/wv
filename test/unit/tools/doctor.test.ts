import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { SecretStore } from "../../../src/core/secrets.ts";
import { type Check, runDoctor } from "../../../src/tools/doctor.ts";
import { fakeToolEnv } from "../../fakes/tools.ts";

const keyring: SecretStore = {
  backend: "keyring",
  get: async () => null,
  set: async () => {},
  delete: async () => false,
};
const HEALTHY = {
  "/usr/bin/mpv": "mpv v0.42.0\n",
  "/usr/bin/ffmpeg": "ffmpeg version 9.0.2\n",
  "/usr/bin/ffprobe": "ffprobe version 9.0.2\n",
  "/usr/bin/yt-dlp": "2026.12.12\n",
  "/usr/bin/node": "v24.1.0\n",
};

function setup(config?: string) {
  const home = mkdtempSync(join(tmpdir(), "wv-doc-"));
  const paths = resolvePaths({
    env: { XDG_RUNTIME_DIR: join(home, "run") },
    platform: "linux",
    home,
    uid: 1000,
  });
  if (config) {
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(paths.configFile, config);
  }
  return paths;
}

async function doctor(bins: Record<string, string>, config?: string) {
  const paths = setup(config);
  const report = await runDoctor({
    paths,
    toolEnv: fakeToolEnv(bins, paths.binDir),
    distro: "arch",
    keyring,
    selfPath: "/opt/wv",
    uid: 1000,
  });
  const by = Object.fromEntries(report.checks.map((c) => [c.id, c])) as Record<
    string,
    Check | undefined
  >;
  return { report, by };
}

test("healthy environment has no errors", async () => {
  const { report, by } = await doctor(HEALTHY);
  expect(report.ok).toBe(true);
  expect(by["js-runtime"]?.summary).toContain("node v24.1.0");
  expect(by.database?.status).toBe("info");
  expect(by.deno).toBeUndefined();
  expect(by.librespot).toBeUndefined();
});

test("missing mpv is an error with a distro fix", async () => {
  const { "/usr/bin/mpv": _, ...rest } = HEALTHY;
  const { report, by } = await doctor(rest);
  expect(report.ok).toBe(false);
  expect(by.mpv).toMatchObject({ status: "error", fix: "sudo pacman -S mpv" });
});

test("old node with no quickjs leaves yt-dlp without a JS runtime", async () => {
  const { by } = await doctor({ ...HEALTHY, "/usr/bin/node": "v20.11.0\n" });
  expect(by["js-runtime"]?.status).toBe("error");
  expect(by["js-runtime"]?.summary).toContain("node v20.11.0 is older than 22");
  expect(by["js-runtime"]?.fix).toContain("sudo pacman -S nodejs");
});

test("yt-dlp without EJS support is a warning", async () => {
  const { by } = await doctor({ ...HEALTHY, "/usr/bin/yt-dlp": "2025.10.22\n" });
  expect(by["yt-dlp"]?.status).toBe("warn");
  expect(by["yt-dlp"]?.fixWith).toBe("yt-dlp");
});

test("--fix targets: missing yt-dlp and a missing JS runtime; healthy checks have none", async () => {
  const { "/usr/bin/yt-dlp": _, "/usr/bin/node": __, ...rest } = HEALTHY;
  const { by } = await doctor(rest);
  expect(by["yt-dlp"]).toMatchObject({ status: "error", fixWith: "yt-dlp" });
  expect(by["js-runtime"]).toMatchObject({ status: "error", fixWith: "qjs" });
  expect(by["js-runtime"]?.fix).toContain("wv doctor --fix");
  const healthy = await doctor(HEALTHY);
  expect(healthy.report.checks.filter((c) => c.fixWith)).toEqual([]);
});

test("deno on PATH is reported as never used", async () => {
  const { by } = await doctor({ ...HEALTHY, "/usr/bin/deno": "deno 2.6.0\n" });
  expect(by.deno?.status).toBe("info");
});

test("librespot is required only when configured as the engine", async () => {
  const { by } = await doctor(HEALTHY, '[sources.spotify]\nenabled = true\nengine = "librespot"\n');
  expect(by.librespot?.status).toBe("error");
});

test("invalid config is an error, unknown keys a warning", async () => {
  expect((await doctor(HEALTHY, "[playback]\nvolume_step = -1\n")).by.config?.status).toBe("error");
  expect((await doctor(HEALTHY, "[playback]\nvolum = 1\n")).by.config?.status).toBe("warn");
});

test("an unreachable keyring is a warning naming the fallback file", async () => {
  const paths = setup();
  const broken: SecretStore = {
    ...keyring,
    get: () => Promise.reject(new Error("libsecret not available")),
  };
  const report = await runDoctor({
    paths,
    toolEnv: fakeToolEnv(HEALTHY, paths.binDir),
    distro: "arch",
    keyring: broken,
    selfPath: "/opt/wv",
    uid: 1000,
  });
  const secrets = report.checks.find((c) => c.id === "secrets");
  expect(secrets?.status).toBe("warn");
  expect(secrets?.summary).toContain(paths.secretsFile);
  expect(secrets?.fix).toBe("sudo pacman -S libsecret");
});
