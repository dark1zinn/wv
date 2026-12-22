import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { SecretStore } from "../../../src/core/secrets.ts";
import { type Check, type DoctorDeps, runDoctor } from "../../../src/tools/doctor.ts";
import { librespotDirs } from "../../../src/tools/librespot.ts";
import type { TmuxResult } from "../../../src/tui/images/tmux.ts";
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

/** Not a TTY and not in tmux: the images check probes nothing. */
const NO_TERMINAL: DoctorDeps["terminal"] = {
  env: {},
  stdin: { on: () => {}, off: () => {}, resume: () => {}, pause: () => {} },
  stdout: { write: () => {} },
  run: async () => ({ code: 1, stdout: "" }),
};

async function doctor(
  bins: Record<string, string>,
  config?: string,
  terminal: DoctorDeps["terminal"] = NO_TERMINAL,
) {
  const paths = setup(config);
  const report = await runDoctor({
    paths,
    toolEnv: fakeToolEnv(bins, paths.binDir),
    distro: "arch",
    keyring,
    selfPath: "/opt/wv",
    uid: 1000,
    terminal,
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

test("the librespot engine needs librespot >= 0.8 and its login", async () => {
  const config = '[sources.spotify]\nenabled = true\nengine = "librespot"\n';
  const old = await doctor({ ...HEALTHY, "/usr/bin/librespot": "librespot 0.7.1 abc\n" }, config);
  expect(old.by.librespot).toMatchObject({ status: "error", fix: "sudo pacman -S librespot" });
  expect(old.by["librespot-login"]).toMatchObject({
    status: "error",
    fix: "run wv login spotify --librespot",
  });

  const paths = setup(config);
  const systemCacheDir = librespotDirs(paths).systemCacheDir;
  mkdirSync(systemCacheDir, { recursive: true });
  writeFileSync(
    join(systemCacheDir, "credentials.json"),
    JSON.stringify({ username: "alice", auth_type: 1, auth_data: "ZmFrZQ==" }),
  );
  const report = await runDoctor({
    paths,
    toolEnv: fakeToolEnv(
      { ...HEALTHY, "/usr/bin/librespot": "librespot 0.8.0 abc\n" },
      paths.binDir,
    ),
    distro: "arch",
    keyring,
    selfPath: "/opt/wv",
    uid: 1000,
    terminal: NO_TERMINAL,
  });
  const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  expect(by.librespot?.status).toBe("ok");
  expect(by["librespot-login"]).toMatchObject({ status: "ok", summary: "logged in as alice" });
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
    terminal: NO_TERMINAL,
  });
  const secrets = report.checks.find((c) => c.id === "secrets");
  expect(secrets?.status).toBe("warn");
  expect(secrets?.summary).toContain(paths.secretsFile);
  expect(secrets?.fix).toBe("sudo pacman -S libsecret");
});

/** A fake tmux answering `responses` by joined argv; records calls. */
function fakeTmux(responses: Record<string, string>, calls: string[] = []) {
  return async (args: readonly string[]): Promise<TmuxResult> => {
    calls.push(args.join(" "));
    const out = responses[args.join(" ")];
    return out === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: out };
  };
}

/** A TTY whose terminal answers each probe with `answer(query)` in one chunk. */
function fakeTty(answer: (query: string) => string) {
  const listeners = new Set<(d: Buffer) => void>();
  return {
    stdin: {
      isTTY: true,
      isRaw: false,
      setRawMode: () => {},
      on: (_: "data", cb: (d: Buffer) => void) => listeners.add(cb),
      off: (_: "data", cb: (d: Buffer) => void) => listeners.delete(cb),
      resume: () => {},
      pause: () => {},
    },
    stdout: {
      isTTY: true,
      write: (s: string) =>
        queueMicrotask(() => {
          for (const cb of listeners) cb(Buffer.from(answer(s), "latin1"));
        }),
    },
  };
}

const TMUX_CONF =
  "add to ~/.tmux.conf: set -g allow-passthrough on and set -ga update-environment 'KITTY_WINDOW_ID TERM_PROGRAM'";

const CLIENT = "display -p #{client_termname}\t#{client_termtype}\t#{client_termfeatures}";

test("images: kitty in tmux with passthrough off is fine on auto (wv turns it on), changing nothing", async () => {
  const calls: string[] = [];
  const run = fakeTmux(
    {
      "show -Apv allow-passthrough": "off\n",
      "show -gv update-environment": "DISPLAY\nSSH_AUTH_SOCK\nTERM_PROGRAM\n",
      [CLIENT]: "xterm-kitty\t\t\n",
    },
    calls,
  );
  const { report, by } = await doctor(HEALTHY, undefined, {
    env: { TMUX: "x" },
    run,
    ...fakeTty(() => "\x1b[?1;2c"),
  });
  expect(by.images).toMatchObject({
    status: "info",
    summary:
      "kitty graphics once wv starts; tmux allow-passthrough is off; wv turns it on for its own pane; tmux update-environment lacks KITTY_WINDOW_ID",
    fix: TMUX_CONF,
  });
  expect(calls.some((c) => c.startsWith("set"))).toBe(false);
  expect(report.ok).toBe(true);
});

test("images: kitty in tmux with passthrough off warns when wv won't turn it on", async () => {
  const tmux = (pt: Record<string, string>) =>
    fakeTmux({
      ...pt,
      "show -gv update-environment": "KITTY_WINDOW_ID TERM_PROGRAM\n",
      [CLIENT]: "xterm-kitty\t\t\n",
    });
  const check = async (config: string | undefined, run: DoctorDeps["terminal"]["run"]) =>
    (
      await doctor(HEALTHY, config, {
        env: { TMUX: "x", COLORTERM: "truecolor" },
        run,
        ...fakeTty(() => "\x1b[?1;2c"),
      })
    ).by.images;
  // `force` skips the check the TUI would make, so nothing turns it on.
  expect(
    await check(
      '[ui.images]\ntmux_passthrough = "force"\n',
      tmux({ "show -Apv allow-passthrough": "off\n" }),
    ),
  ).toMatchObject({
    status: "warn",
    fix: "add to ~/.tmux.conf: set -g allow-passthrough on",
  });
  // tmux before 3.3 has no such option.
  expect(await check(undefined, tmux({}))).toMatchObject({ status: "warn" });
  // The user chose no graphics through tmux: nothing to fix.
  expect(
    await check(
      '[ui.images]\ntmux_passthrough = "off"\n',
      tmux({ "show -Apv allow-passthrough": "on\n" }),
    ),
  ).toEqual({
    id: "images",
    title: "images",
    status: "info",
    summary: "halfblock: ui.images.tmux_passthrough is off",
  });
});

test("images: kitty through a well-configured tmux is ok", async () => {
  const run = fakeTmux({
    "show -Apv allow-passthrough": "all\n",
    "show -gv update-environment": "DISPLAY KITTY_WINDOW_ID TERM_PROGRAM\n",
    [CLIENT]: "xterm-kitty\t\n",
  });
  const tty = fakeTty((q) => {
    const id = /_Gi=(\d+),/.exec(q)?.[1];
    return `\x1b[?1;2c\x1b_Gi=${id};OK\x1b\\\x1b[0n`;
  });
  const { by } = await doctor(HEALTHY, undefined, { env: { TMUX: "x" }, run, ...tty });
  expect(by.images).toEqual({
    id: "images",
    title: "images",
    status: "ok",
    summary: "kitty via tmux passthrough",
  });
});

test("images: a sixel terminal in tmux gets halfblock as info, with no tmux advice", async () => {
  const run = fakeTmux({
    "show -Apv allow-passthrough": "off\n",
    "show -gv update-environment": "DISPLAY\n",
    [CLIENT]: "foot\tfoot(1.21.0)\tRGB,sixel\n",
  });
  const { by } = await doctor(HEALTHY, undefined, {
    env: { TMUX: "x", COLORTERM: "truecolor" },
    run,
    ...fakeTty(() => "\x1b[?1;2;4c"),
  });
  expect(by.images).toEqual({
    id: "images",
    title: "images",
    status: "info",
    summary: "halfblock: sixel/iTerm2 images don't survive tmux redraws",
  });
});

test("images: an unrecognised terminal in tmux gets the tmux advice without a warning", async () => {
  const run = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    "show -gv update-environment": "DISPLAY\n",
  });
  const { by } = await doctor(HEALTHY, "[ui]\nshow_art = false\n", {
    env: { TMUX: "x", COLORTERM: "truecolor" },
    run,
    ...fakeTty(() => "\x1b[?1;2c\x1b[0n"),
  });
  expect(by.images).toMatchObject({
    status: "info",
    summary:
      "halfblock: terminal has no image protocol; ui.show_art is off; tmux update-environment lacks KITTY_WINDOW_ID, TERM_PROGRAM",
    fix: "add to ~/.tmux.conf: set -ga update-environment 'KITTY_WINDOW_ID TERM_PROGRAM'",
  });
});

test("images: outside tmux and not a TTY is info with no fix", async () => {
  const { by } = await doctor(HEALTHY);
  expect(by.images).toEqual({
    id: "images",
    title: "images",
    status: "info",
    summary: "not probed (not a terminal)",
  });
});
