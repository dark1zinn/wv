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

test("with --json the config issues are machine-readable on stderr", () => {
  const r = Bun.spawnSync([process.execPath, WV, "--json", "config", "get", "playback"], {
    env: brokenConfigEnv(),
  });
  expect(r.stdout.toString()).toBe("");
  const doc = JSON.parse(r.stderr.toString());
  expect(doc.error.issues[0].key).toBe("playback.volume_step");
});
