import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const WV = resolve(import.meta.dir, "../../../src/bin/wv.ts");

function brokenConfigEnv(): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), "wv-cli-"));
  mkdirSync(join(home, "config", "wv"), { recursive: true });
  writeFileSync(join(home, "config", "wv", "config.toml"), "[playback]\nvolume_step = -3\n");
  return {
    ...(process.env as Record<string, string>),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    NO_COLOR: "1",
  };
}

test("a broken config.toml is a readable error, not a stack trace", () => {
  const r = Bun.spawnSync([process.execPath, WV, "config", "get", "playback.volume_step"], {
    env: brokenConfigEnv(),
  });
  const err = r.stderr.toString();
  expect(r.exitCode).toBe(1);
  expect(err).toContain("playback.volume_step");
  expect(err).toContain("fix: wv config edit");
  expect(err).not.toContain("    at ");
});

function wv(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "wv-cli-"));
  const r = Bun.spawnSync([process.execPath, WV, ...args], {
    env: {
      ...(process.env as Record<string, string>),
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_RUNTIME_DIR: home,
      NO_COLOR: "1",
    },
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

test.each([
  [["config"], "wv config"],
  [["library"], "wv library"],
  [["config", "nope"], "wv config"],
  [["config", "set", "ui.theme"], "wv config set"],
  [["--quiet", "queue", "add"], "wv queue add"],
  [["search"], "wv search"],
  [["nope"], "wv"],
  [["sync", "--dry-rnu"], "wv sync"],
  [["next", "extra"], "wv next"],
])("a usage error of %j points to the help of that command", (args, command) => {
  const r = wv(...args);
  expect(r.code).toBe(2);
  expect(r.stderr).toEndWith(`\nRun '${command} --help' for usage.\n`);
});

test.each([
  [["config", "get"], "USAGE wv config get "],
  [["playlist", "link"], "USAGE wv playlist link "],
  // The value of --playlist, not the subcommand `wv sync issues`.
  [["sync", "--playlist", "issues"], "USAGE wv sync "],
])("the help of %j shows what to type", (args, usage) => {
  expect(wv(...args, "--help").stdout).toContain(usage);
});

test("with --json a usage error is machine-readable on stderr", () => {
  const r = wv("--json", "sync", "--dry-rnu");
  expect(r.code).toBe(2);
  expect(r.stdout).toBe("");
  expect(JSON.parse(r.stderr)).toEqual({
    v: 1,
    error: { message: "Unknown option --dry-rnu", code: 2 },
  });
});

test("with --json the config issues are machine-readable on stderr", () => {
  const r = Bun.spawnSync([process.execPath, WV, "--json", "config", "get", "playback"], {
    env: brokenConfigEnv(),
  });
  expect(r.stdout.toString()).toBe("");
  const doc = JSON.parse(r.stderr.toString());
  expect(doc.error.issues[0].key).toBe("playback.volume_step");
});
