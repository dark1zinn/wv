import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeDiscord, parseDiscordArgs } from "../../../src/cli/commands/discord.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";

test("wv discord arguments", () => {
  expect(parseDiscordArgs([])).toEqual({ kind: "status" });
  expect(parseDiscordArgs(["status"])).toEqual({ kind: "status" });
  expect(parseDiscordArgs(["on"])).toEqual({ kind: "set", params: { enabled: true } });
  expect(parseDiscordArgs(["off"])).toEqual({ kind: "set", params: { enabled: false } });
  expect(parseDiscordArgs(["private"])).toEqual({ kind: "toggle-private" });
  expect(parseDiscordArgs(["private", "off"])).toEqual({ kind: "set", params: { private: false } });
  for (const bad of [
    ["nope"],
    ["on", "now"],
    ["private", "maybe"],
    ["private", "on", "x"],
    ["status", "x"],
  ]) {
    let err: unknown;
    try {
      parseDiscordArgs(bad);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exit).toBe(Exit.usage);
  }
});

test("the status line says what Discord shows", () => {
  const base = { enabled: true, private: false } as const;
  expect(
    describeDiscord({
      ...base,
      state: "connected",
      activity: { details: "Song", state: "Artist" },
    }),
  ).toBe("Discord presence: showing Song - Artist");
  expect(describeDiscord({ ...base, state: "searching", activity: null })).toContain("waiting");
});

test("wv discord with a bad argument is a usage error before reaching the daemon", () => {
  const home = mkdtempSync(join(tmpdir(), "wv-cli-discord-"));
  try {
    const r = Bun.spawnSync(
      [
        process.execPath,
        resolve(import.meta.dir, "../../../src/bin/wv.ts"),
        "--no-daemon",
        "discord",
        "private",
        "maybe",
      ],
      {
        env: {
          ...(process.env as Record<string, string>),
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_RUNTIME_DIR: join(home, "run"),
          NO_COLOR: "1",
        },
      },
    );
    expect(r.exitCode).toBe(Exit.usage);
    expect(r.stderr.toString()).toContain("usage: wv discord");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
