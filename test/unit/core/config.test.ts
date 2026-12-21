import { describe, expect, test } from "bun:test";
import {
  ConfigError,
  defaultConfig,
  getConfigKey,
  parseConfig,
} from "../../../src/core/config/load.ts";

describe("config", () => {
  test("empty file yields the documented defaults", () => {
    const { config, warnings } = parseConfig("", "c.toml");
    expect(config).toEqual(defaultConfig);
    expect(warnings).toEqual([]);
    expect(config.library.root).toBe("~/Music");
    expect(config.sources.order).toEqual(["local", "ytmusic"]);
    expect(config.playback.eq.custom).toHaveLength(10);
    expect(config.ui.images.protocol).toBe("auto");
  });

  test("partial tables keep defaults for missing keys", () => {
    const { config } = parseConfig(
      "[playback]\nvolume_step = 10\n[ui.images]\nprotocol = 'kitty'\n",
      "c.toml",
    );
    expect(config.playback.volume_step).toBe(10);
    expect(config.playback.normalize).toBe("replaygain");
    expect(config.ui.images.protocol).toBe("kitty");
    expect(config.ui.images.tmux_passthrough).toBe("auto");
  });

  test("unknown keys are warnings, not errors", () => {
    const { warnings } = parseConfig("[playback]\nvolume_stpe = 3\n[nope]\nx = 1\n", "c.toml");
    expect(warnings.map((w) => w.key)).toEqual(["playback.volume_stpe", "nope"]);
  });

  test("invalid values report dotted keys", () => {
    const parse = () =>
      parseConfig('[playback]\nnormalize = "loud"\n[sync]\ninterval = "soon"\n', "c.toml");
    expect(parse).toThrow(ConfigError);
    try {
      parse();
    } catch (e) {
      expect((e as ConfigError).issues.map((i) => i.key).sort()).toEqual([
        "playback.normalize",
        "sync.interval",
      ]);
    }
  });

  test("rejects duplicate and empty source lists", () => {
    expect(() => parseConfig('[sources]\norder = ["local", "local"]\n', "c.toml")).toThrow(
      ConfigError,
    );
    expect(() => parseConfig("[sources]\norder = []\n", "c.toml")).toThrow(ConfigError);
  });

  test("likes.write_to accepts a mode or a provider list", () => {
    expect(parseConfig('[likes]\nwrite_to = "primary"\n', "c").config.likes.write_to).toBe(
      "primary",
    );
    expect(parseConfig('[likes]\nwrite_to = ["ytmusic"]\n', "c").config.likes.write_to).toEqual([
      "ytmusic",
    ]);
    expect(() => parseConfig('[likes]\nwrite_to = ["deezer"]\n', "c")).toThrow(ConfigError);
  });

  test("ytdlp.js_runtime must name a supported runtime", () => {
    expect(
      parseConfig('[ytdlp]\njs_runtime = "node:/usr/bin/node"\n', "c").config.ytdlp.js_runtime,
    ).toBe("node:/usr/bin/node");
    expect(() => parseConfig('[ytdlp]\njs_runtime = "deno:/usr/bin/deno"\n', "c")).toThrow(
      ConfigError,
    );
  });

  test("TOML syntax errors become ConfigError", () => {
    expect(() => parseConfig("[playback\n", "c.toml")).toThrow(ConfigError);
  });

  test("getConfigKey reads dotted paths and rejects unknown ones", () => {
    expect(getConfigKey(defaultConfig, "playback.eq.preset")).toBe("flat");
    expect(getConfigKey(defaultConfig, "playback.nope")).toBeUndefined();
    expect(getConfigKey(defaultConfig, "playback.volume_step.x")).toBeUndefined();
    expect(getConfigKey(defaultConfig, "constructor")).toBeUndefined();
  });
});
