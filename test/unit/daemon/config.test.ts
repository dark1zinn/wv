import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config/load.ts";
import type { Config } from "../../../src/core/config/schema.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { appliesLive, ConfigService } from "../../../src/daemon/config.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";

const ORIGINAL = `# my settings
[playback]
gapless = true   # keep
volume_step = 5

# appearance
[ui]
keymap = "default"
`;

describe("ConfigService", () => {
  let dir: string;
  let file: string;
  let config: Config;
  let events: { key: string; value: unknown }[];
  let applied: string[];
  let svc: ConfigService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-cfgsvc-"));
    file = join(dir, "config.toml");
    writeFileSync(file, ORIGINAL);
    config = (await loadConfig(file)).config;
    events = [];
    applied = [];
    svc = new ConfigService({
      file,
      config,
      log: nullLogger,
      emit: (_topic, p) => events.push(p),
      onApply: (key) => void applied.push(key),
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rejection = async (key: string, value: unknown) => {
    try {
      await svc.set(key, value);
    } catch (e) {
      return e as RpcError;
    }
    throw new Error("expected a rejection");
  };

  test("an invalid value is INVALID_PARAMS with the schema's message; nothing changes", async () => {
    const e = await rejection("playback.normalize", "loud");
    expect(e).toBeInstanceOf(RpcError);
    expect(e.code).toBe(RpcCode.INVALID_PARAMS);
    expect(e.message).toStartWith("playback.normalize: ");
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect(events).toEqual([]);
  });

  test("an unknown key is INVALID_PARAMS", async () => {
    const e = await rejection("playback.volume", 3);
    expect(e.code).toBe(RpcCode.INVALID_PARAMS);
    expect(e.message).toBe("playback.volume: unknown config key");
  });

  test("writes in place keeping comments, atomically (no temp file left)", async () => {
    await svc.set("playback.gapless", false);
    await svc.set("playback.normalize", "loudnorm");
    expect(readFileSync(file, "utf8")).toBe(
      ORIGINAL.replace("gapless = true", "gapless = false").replace(
        "volume_step = 5\n",
        'volume_step = 5\nnormalize = "loudnorm"\n',
      ),
    );
    expect(readdirSync(dir)).toEqual(["config.toml"]);
  });

  test("a live key is assigned into the daemon's config object in place and announced", async () => {
    const playback = config.playback;
    const r = await svc.set("playback.autoplay", "false");
    expect(r).toEqual({ key: "playback.autoplay", value: false, restart: false });
    expect(config.playback).toBe(playback);
    expect(playback.autoplay).toBe(false);
    expect(applied).toEqual(["playback.autoplay"]);
    expect(events).toEqual([{ key: "playback.autoplay", value: false }]);
    expect((svc.get().config as Config).playback.autoplay).toBe(false);
  });

  test("a key the daemon can't apply live is saved, reported with restart, not applied", async () => {
    const r = await svc.set("library.root", "/srv/music");
    expect(r).toEqual({ key: "library.root", value: "/srv/music", restart: true });
    expect(config.library.root).toBe("~/Music");
    expect(applied).toEqual([]);
    expect((svc.get().config as Config).library.root).toBe("/srv/music");
    expect(events).toEqual([{ key: "library.root", value: "/srv/music" }]);
  });

  test("concurrent sets are serialized, none lost", async () => {
    await Promise.all([
      svc.set("ui.keymap", "vim"),
      svc.set("ui.icons", "ascii"),
      svc.set("ui.mouse", false),
    ]);
    const { config: saved } = await loadConfig(file);
    expect([saved.ui.keymap, saved.ui.icons, saved.ui.mouse]).toEqual(["vim", "ascii", false]);
  });
});

test("live keys", () => {
  expect(appliesLive("playback.eq.custom")).toBe(true);
  expect(appliesLive("ui.images.protocol")).toBe(true);
  expect(appliesLive("library.root")).toBe(false);
  expect(appliesLive("sync.mirror_confirm_first_run")).toBe(false);
  expect(appliesLive("providers.metadata")).toBe(false);
});
