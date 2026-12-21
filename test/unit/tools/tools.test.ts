import { describe, expect, test } from "bun:test";
import { compareVersions, detectTool } from "../../../src/tools/binaries.ts";
import { detectDistro, installHint } from "../../../src/tools/install-hints.ts";
import { fakeToolEnv as fakeEnv } from "../../fakes/tools.ts";
import {
  resolveJsRuntime,
  ytdlpRuntimeArgs,
  ytdlpRuntimeEnv,
} from "../../../src/tools/jsruntime.ts";

describe("detectTool", () => {
  test("parses versions from each tool's banner", async () => {
    const env = fakeEnv({
      "/usr/bin/mpv": "mpv v0.42.0 Copyright © 2000-2026 mpv/MPlayer/mplayer2 projects\n",
      "/usr/bin/ffmpeg": "ffmpeg version n9.0.2 Copyright (c) 2000-2026\n",
      "/usr/bin/yt-dlp": "2026.12.12\n",
      "/usr/bin/node": "v24.22.3\n",
      "/usr/bin/librespot": "librespot 0.7.1 abcdef (Built on 2026-01-01)\n",
    });
    expect((await detectTool("mpv", env)).version).toBe("0.42.0");
    expect((await detectTool("ffmpeg", env)).version).toBe("9.0.2");
    expect((await detectTool("yt-dlp", env)).version).toBe("2026.12.12");
    expect((await detectTool("node", env)).version).toBe("24.22.3");
    expect((await detectTool("librespot", env)).version).toBe("0.7.1");
    expect(await detectTool("deno", env)).toEqual({
      name: "deno",
      path: null,
      version: null,
      managed: false,
    });
  });

  test("prefers the managed copy of managed tools", async () => {
    const env = fakeEnv({ "/usr/bin/yt-dlp": "2025.01.01\n", "/data/bin/yt-dlp": "2026.12.12\n" });
    expect(await detectTool("yt-dlp", env)).toEqual({
      name: "yt-dlp",
      path: "/data/bin/yt-dlp",
      version: "2026.12.12",
      managed: true,
    });
  });

  test("a managed copy that doesn't run falls back to the system one", async () => {
    const env = fakeEnv({ "/usr/bin/yt-dlp": "2026.12.12\n", "/data/bin/yt-dlp": "garbage" });
    expect(await detectTool("yt-dlp", env)).toEqual({
      name: "yt-dlp",
      path: "/usr/bin/yt-dlp",
      version: "2026.12.12",
      managed: false,
    });
    // Without a working system copy the managed error is what gets reported.
    const only = await detectTool("yt-dlp", fakeEnv({ "/data/bin/yt-dlp": "garbage" }));
    expect(only).toMatchObject({ path: "/data/bin/yt-dlp", managed: true });
    expect(only.error).toContain("couldn't read version");
  });

  test("reports binaries whose version can't be read", async () => {
    const t = await detectTool("mpv", fakeEnv({ "/usr/bin/mpv": "garbage" }));
    expect(t.path).toBe("/usr/bin/mpv");
    expect(t.error).toContain("couldn't read version");
  });
});

test("compareVersions", () => {
  expect(compareVersions("24.1.0", "22")).toBeGreaterThan(0);
  expect(compareVersions("20.18.0", "22")).toBeLessThan(0);
  expect(compareVersions("2025.11.12", "2025.11.12")).toBe(0);
  expect(compareVersions("2025.10.22", "2025.11.12")).toBeLessThan(0);
  expect(compareVersions("1.0.0-rc1", "1.0.0")).toBe(0);
});

describe("resolveJsRuntime", () => {
  const none = { name: "node", path: null, version: null, managed: false } as const;
  const qjsNone = { ...none, name: "qjs" } as const;
  const base = {
    configured: "",
    allowSelfBun: false,
    node: none,
    qjs: qjsNone,
    selfPath: "/opt/wv",
  };

  test("config wins over everything", () => {
    const rt = resolveJsRuntime({
      ...base,
      configured: "quickjs:/opt/qjs",
      node: { ...none, path: "/n", version: "24.0.0" },
    });
    expect(rt).toEqual({ kind: "quickjs", path: "/opt/qjs", via: "config" });
  });

  test("node >= 22, then managed quickjs, then opt-in self, then none", () => {
    expect(
      resolveJsRuntime({ ...base, node: { ...none, path: "/n", version: "22.0.0" } }),
    ).toMatchObject({ kind: "node", path: "/n" });
    const qjs = { name: "qjs", path: "/data/bin/qjs", version: "0.10.1", managed: true } as const;
    expect(
      resolveJsRuntime({ ...base, node: { ...none, path: "/n", version: "20.9.0" }, qjs }),
    ).toMatchObject({ kind: "quickjs", via: "quickjs" });
    expect(resolveJsRuntime({ ...base, qjs: { ...qjs, managed: false } })).toEqual({
      kind: "none",
    });
    const self = resolveJsRuntime({ ...base, allowSelfBun: true });
    expect(self).toEqual({ kind: "bun", path: "/opt/wv", via: "self" });
    expect(ytdlpRuntimeEnv(self)).toEqual({ BUN_BE_BUN: "1" });
  });

  test("yt-dlp args always disable the default runtimes first", () => {
    expect(ytdlpRuntimeArgs({ kind: "none" })).toEqual(["--no-js-runtimes"]);
    expect(ytdlpRuntimeArgs({ kind: "node", path: "/n", via: "node" })).toEqual([
      "--no-js-runtimes",
      "--js-runtimes",
      "node:/n",
    ]);
  });
});

describe("install hints", () => {
  test("maps os-release families", () => {
    expect(detectDistro('NAME="Arch Linux"\nID=arch\n', "linux")).toBe("arch");
    expect(detectDistro('ID=pop\nID_LIKE="ubuntu debian"\nVERSION_ID=22.04\n', "linux")).toBe(
      "debian",
    );
    expect(detectDistro("ID=nixos\n", "linux")).toBe("nixos");
    expect(detectDistro("ID=weird\n", "linux")).toBe("unknown");
    expect(detectDistro(null, "darwin")).toBe("macos");
  });

  test("uses distro package names", () => {
    expect(installHint("mpv", "debian")).toBe("sudo apt install mpv");
    expect(installHint("node", "nixos")).toBe("nix profile install nixpkgs#nodejs_24");
    expect(installHint("ffmpeg", "gentoo")).toBe("sudo emerge media-video/ffmpeg");
    expect(installHint("yt-dlp", "unknown")).toBe("install yt-dlp with your package manager");
  });
});
