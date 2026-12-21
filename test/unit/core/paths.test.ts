import { describe, expect, test } from "bun:test";
import { expandHome, resolvePaths } from "../../../src/core/paths.ts";

describe("resolvePaths", () => {
  test("uses XDG defaults on Linux", () => {
    const p = resolvePaths({
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      platform: "linux",
      home: "/h",
      uid: 1000,
    });
    expect(p.configFile).toBe("/h/.config/wv/config.toml");
    expect(p.db).toBe("/h/.local/share/wv/wv.db");
    expect(p.artDir).toBe("/h/.cache/wv/art");
    expect(p.logFile).toBe("/h/.local/state/wv/wvd.log");
    expect(p.socket).toBe("/run/user/1000/wv/wvd.sock");
  });

  test("honours absolute XDG overrides and ignores relative ones", () => {
    const p = resolvePaths({
      env: { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "relative/data", XDG_RUNTIME_DIR: "/r" },
      platform: "linux",
      home: "/h",
      uid: 1,
    });
    expect(p.configDir).toBe("/cfg/wv");
    expect(p.dataDir).toBe("/h/.local/share/wv");
  });

  test("falls back to $TMPDIR/wv-$UID without XDG_RUNTIME_DIR", () => {
    const p = resolvePaths({ env: { TMPDIR: "/tmp/x" }, platform: "linux", home: "/h", uid: 42 });
    expect(p.runtimeDir).toBe("/tmp/x/wv-42");
    expect(p.lockFile).toBe("/tmp/x/wv-42/wvd.lock");
  });

  test("uses ~/Library on macOS", () => {
    const p = resolvePaths({
      env: { TMPDIR: "/var/t" },
      platform: "darwin",
      home: "/Users/u",
      uid: 501,
    });
    expect(p.configFile).toBe("/Users/u/Library/Application Support/wv/config/config.toml");
    expect(p.db).toBe("/Users/u/Library/Application Support/wv/wv.db");
    expect(p.cacheDir).toBe("/Users/u/Library/Caches/wv");
  });
});

test("expandHome only expands a leading ~", () => {
  expect(expandHome("~/Music", "/h")).toBe("/h/Music");
  expect(expandHome("~", "/h")).toBe("/h");
  expect(expandHome("/srv/~/x", "/h")).toBe("/srv/~/x");
  expect(expandHome("~other/x", "/h")).toBe("~other/x");
});
