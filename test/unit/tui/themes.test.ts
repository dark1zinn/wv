import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_THEMES,
  builtinTheme,
  loadTheme,
  parseThemeFile,
  THEME_TOKENS,
  ThemeError,
} from "../../../src/tui/theme/themes.ts";

const dir = mkdtempSync(join(tmpdir(), "wv-themes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("every built-in theme defines every token as #rrggbb", () => {
  for (const name of BUILTIN_THEMES) {
    const t = builtinTheme(name);
    for (const token of THEME_TOKENS) expect(t[token]).toMatch(/^#[0-9a-f]{6}$/);
  }
});

test("built-ins carry the demo's values (DemoSpec §9.1)", () => {
  expect(builtinTheme("wave")).toMatchObject({
    bg: "#0f1117",
    accent: "#5ad4c8",
    accent_text: "#0f1117",
  });
  expect(builtinTheme("wave-light")).toMatchObject({ bg: "#f7f8fa", sel_bg: "#d3e2ff" });
  expect(builtinTheme("high-contrast")).toMatchObject({ text: "#ffffff", accent2: "#ffff00" });
  expect(builtinTheme("mono")).toMatchObject({ bar_todo: "#555555", mono: true });
  expect(builtinTheme("wave").mono).toBe(false);
});

test("a custom theme overrides its base", () => {
  const t = parseThemeFile("dusk", 'base = "wave-light"\naccent = "#FF8800"\n', "dusk.toml");
  expect(t.name).toBe("dusk");
  expect(t.accent).toBe("#ff8800");
  expect(t.bg).toBe(builtinTheme("wave-light").bg);
  expect(t.mono).toBe(false);
});

test("a custom theme on mono stays mono; the default base is wave", () => {
  expect(parseThemeFile("grey", 'base = "mono"', "f").mono).toBe(true);
  expect(parseThemeFile("x", 'ok = "#00ff00"', "f").bg).toBe(builtinTheme("wave").bg);
});

test("typos, bad colours and bad TOML are ThemeErrors naming the key", () => {
  expect(() => parseThemeFile("x", 'acent = "#ffffff"', "x.toml")).toThrow(ThemeError);
  try {
    parseThemeFile("x", 'accent = "orange"', "x.toml");
  } catch (e) {
    expect((e as ThemeError).issues[0]).toStartWith("accent:");
  }
  expect(() => parseThemeFile("x", "accent = ", "x.toml")).toThrow(ThemeError);
  expect(() => parseThemeFile("x", 'base = "solarized"', "x.toml")).toThrow(ThemeError);
});

test("loadTheme reads <themesDir>/<name>.toml and rejects missing files and paths", async () => {
  writeFileSync(join(dir, "night.toml"), 'accent = "#123456"\n');
  expect((await loadTheme("night", dir)).accent).toBe("#123456");
  expect((await loadTheme("mono", dir)).name).toBe("mono");
  await expect(loadTheme("absent", dir)).rejects.toThrow(ThemeError);
  await expect(loadTheme("../night", dir)).rejects.toThrow(ThemeError);
});
