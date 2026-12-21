import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../../../src/core/config/load.ts";
import { NEW_CONFIG, parseConfigValue, writeConfigValue } from "../../../src/core/config/write.ts";

describe("parseConfigValue (wv config set <key> <value>)", () => {
  test("booleans and numbers for keys of that type", () => {
    expect(parseConfigValue("playback.gapless", "false")).toBe(false);
    expect(parseConfigValue("playback.volume_step", "10")).toBe(10);
    expect(parseConfigValue("playback.crossfade", "1.5")).toBe(1.5);
  });

  test("text keys keep text that looks like a number, a boolean or a list", () => {
    expect(parseConfigValue("ui.theme", "5")).toBe("5");
    expect(parseConfigValue("ui.theme", "true")).toBe("true");
    expect(parseConfigValue("library.template", "{artist}, {title}")).toBe("{artist}, {title}");
  });

  test("comma lists for list keys, numbers inside them", () => {
    expect(parseConfigValue("sources.order", "local, ytmusic")).toEqual(["local", "ytmusic"]);
    expect(parseConfigValue("discord.blocklist", "one")).toEqual(["one"]);
    expect(parseConfigValue("discord.blocklist", "")).toEqual([]);
    expect(parseConfigValue("playback.eq.custom", "1,2,3,4,5,6,7,8,9,-10")).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, -10,
    ]);
  });

  test("a mode-or-list key takes the mode, else the list", () => {
    expect(parseConfigValue("likes.write_to", "primary")).toBe("primary");
    expect(parseConfigValue("likes.write_to", "spotify,ytmusic")).toEqual(["spotify", "ytmusic"]);
    expect(parseConfigValue("likes.write_to", "spotify")).toEqual(["spotify"]);
  });

  test("an invalid value keeps its natural reading so the schema message fits it", () => {
    expect(parseConfigValue("playback.volume_step", "loud")).toBe("loud");
    expect(parseConfigValue("playback.volume_step", "99")).toBe(99);
  });
});

describe("writeConfigValue", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wv-config-"));
    file = join(dir, "config.toml");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("creates a missing file with the header comment, private", async () => {
    const r = await writeConfigValue(join(dir, "sub", "config.toml"), "ui.keymap", "vim");
    expect(r.value).toBe("vim");
    expect(r.config.ui.keymap).toBe("vim");
    const text = readFileSync(join(dir, "sub", "config.toml"), "utf8");
    expect(text).toBe(`${NEW_CONFIG}\n[ui]\nkeymap = "vim"\n`);
    expect(statSync(join(dir, "sub", "config.toml")).mode & 0o777).toBe(0o600);
  });

  test("keeps the file mode and writes through a symlink", async () => {
    const real = join(dir, "real.toml");
    writeFileSync(real, "# mine\n[ui]\nkeymap = 'default' # k\n");
    chmodSync(real, 0o640);
    symlinkSync(real, file);
    await writeConfigValue(file, "ui.keymap", "helix");
    expect(readFileSync(real, "utf8")).toBe('# mine\n[ui]\nkeymap = "helix" # k\n');
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(statSync(file).isFile()).toBe(true);
  });

  test("rejects unknown keys, tables and invalid values without touching the file", async () => {
    writeFileSync(file, "[ui]\n");
    const issue = async (key: string, value: unknown) => {
      try {
        await writeConfigValue(file, key, value);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as ConfigError).issues[0];
      }
      throw new Error("expected a ConfigError");
    };
    expect(await issue("ui.nope", "x")).toEqual({ key: "ui.nope", message: "unknown config key" });
    expect((await issue("ui.images", "x"))?.message).toContain("is a table");
    expect((await issue("playback.volume_step", 99))?.key).toBe("playback.volume_step");
    expect((await issue("sync.interval", "soon"))?.message).toContain("duration");
    expect((await issue("ui.mouse", { a: 1 }))?.message).toContain("expected a string");
    expect(readFileSync(file, "utf8")).toBe("[ui]\n");
  });
});
