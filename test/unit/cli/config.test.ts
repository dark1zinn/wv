import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const WV = resolve(import.meta.dir, "../../../src/bin/wv.ts");

let home: string;
let file: string;
let env: Record<string, string>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wv-cli-config-"));
  mkdirSync(join(home, "config", "wv"), { recursive: true });
  file = join(home, "config", "wv", "config.toml");
  writeFileSync(file, "# mine\n[sources]\norder = ['local'] # o\n");
  // A private runtime dir: no daemon runs there, so `config set` edits the file itself.
  env = {
    ...(process.env as Record<string, string>),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_RUNTIME_DIR: join(home, "run"),
    NO_COLOR: "1",
  };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const wv = (...args: string[]) => Bun.spawnSync([process.execPath, WV, ...args], { env });

test("wv config set without a daemon edits the file; get shows the effective value", () => {
  const r = wv("config", "set", "sources.order", "ytmusic,local");
  expect(r.stderr.toString()).toBe("");
  expect(r.stdout.toString()).toBe('set sources.order = ["ytmusic","local"]\n');
  expect(readFileSync(file, "utf8")).toBe('# mine\n[sources]\norder = ["ytmusic", "local"] # o\n');
  expect(wv("config", "get", "sources.order").stdout.toString()).toBe(
    '[\n  "ytmusic",\n  "local"\n]\n',
  );
  expect(wv("config", "get", "ui.keymap").stdout.toString()).toBe("default\n");
});

test("wv config set rejects invalid values with the schema message (usage exit code)", () => {
  const r = wv("config", "set", "playback.volume_step", "500");
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain("playback.volume_step");
  const unknown = wv("config", "set", "playback.nope", "1");
  expect(unknown.exitCode).toBe(2);
  expect(unknown.stderr.toString()).toContain("playback.nope: unknown config key");
});
