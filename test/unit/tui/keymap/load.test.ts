import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { KeymapEngine } from "../../../../src/tui/keymap/engine.ts";
import { loadKeymapOverrides, parseOverrides } from "../../../../src/tui/keymap/load.ts";
import { resolveTable } from "../../../../src/tui/keymap/tables.ts";
import { KEYMAP_NAMES, type KeymapName } from "../../../../src/tui/keymap/types.ts";
import {
  tableProblems,
  validateKeymap,
  validateKeymaps,
} from "../../../../src/tui/keymap/validate.ts";

const engineWith = (name: KeymapName, toml: string) => {
  const { overrides, problems } = parseOverrides(toml, name);
  expect(problems).toEqual([]);
  return new KeymapEngine({ keymap: name, overrides, setTimer: () => () => {} });
};

describe("overrides", () => {
  test("layered tables merge, unbind and set the leader", () => {
    const e = engineWith(
      "vim",
      `leader = " "
unbind = ["x"]
[normal]
"C-n" = "down"
"<leader> w" = "view:lyrics"
[visual]
"r" = "remove"
unbind = ["L"]
`,
    );
    expect(e.feed("C-n")).toEqual([{ action: "down", count: 1 }]);
    expect(e.feed("j")).toEqual([{ action: "down", count: 1 }]);
    expect(e.feed("x")).toEqual([]);
    expect(e.state.hint).toBe("x isn’t bound in the vim keymap — press ? for help");
    expect(e.feed("Space")).toEqual([]);
    expect(e.feed("w")).toEqual([{ action: "view:lyrics", count: 1 }]);
    e.setMode("VISUAL");
    expect(e.feed("r")).toEqual([{ action: "remove", count: 1, endsSelection: true }]);
    e.setMode("VISUAL");
    // Unbound from the selection layer, L falls through to NORMAL's like and keeps the mode.
    expect(e.feed("L")).toEqual([{ action: "like", count: 1 }]);
    expect(e.state.mode).toBe("VISUAL");
  });

  test("a user binding replaces the built-in one for the same keys", () => {
    const e = engineWith("vim", `[normal]\n"x" = "yank"\n`);
    expect(e.feed("x")).toEqual([{ action: "yank", count: 1 }]);
    // NORMAL first (x is gone from there), then the selection layer.
    expect(e.bindingsFor("remove")).toEqual([["d", "d"], ["d"], ["x"]]);
  });

  test("unbinding a prefix drops its whole group", () => {
    const e = engineWith("vim", `unbind = ["g"]\n`);
    expect(e.feed("g")).toEqual([]);
    expect(e.state.pending).toEqual([]);
    expect(e.state.hint).toBe("g isn’t bound in the vim keymap — press ? for help");
  });

  test("unbind then rebind the same key", () => {
    const e = engineWith("default", `unbind = ["Space"]\n[normal]\n"Space" = "open"\n`);
    expect(e.feed("Space")).toEqual([{ action: "open", count: 1 }]);
  });

  test("key aliases in files are normalized", () => {
    const e = engineWith("default", `[normal]\n"ctrl-k" = "help"\n"alt-j" = "moveDown"\n`);
    expect(e.feed("C-k")).toEqual([{ action: "help", count: 1 }]);
    expect(e.feed("A-j")).toEqual([{ action: "moveDown", count: 1 }]);
  });

  test("invalid entries are reported and skipped; valid ones still apply", () => {
    const { overrides, problems } = parseOverrides(
      `leader = ","
unbind = "x"
colour = "red"
[normal]
"C-n" = "down"
"Ctrl-n" = "up"
"C-S-p" = "help"
"q" = "dance"
"<leader> l" = "lyrics"
"z" = 3
[visual]
"g g" = "remove"
`,
      "helix",
    );
    expect(problems).toEqual([
      { severity: "warning", key: "leader", message: "only the vim keymap has a leader (ignored)" },
      { severity: "error", key: "unbind", message: "expected a list of key sequences" },
      { severity: "warning", key: "colour", message: "unknown key (ignored)" },
      { severity: "error", key: 'normal."Ctrl-n"', message: "C-n is bound to both down and up" },
      {
        severity: "error",
        key: 'normal."C-S-p"',
        message: 'invalid key sequence "C-S-p" (separate keys with spaces, e.g. "g g", "C-n")',
      },
      { severity: "error", key: 'normal."q"', message: 'unknown action "dance"' },
      {
        severity: "error",
        key: 'normal."<leader> l"',
        message: "the helix keymap has no leader; only vim uses <leader>",
      },
      { severity: "error", key: 'normal."z"', message: "unknown action 3" },
      {
        severity: "error",
        key: 'visual."g g"',
        message: "selection-mode keys must be single keys",
      },
    ]);
    expect(overrides.leader).toBeUndefined();
    expect(overrides.layers.normal?.bind.map((b) => b.keys.join(" "))).toEqual(["C-n", "C-n"]);
  });

  test("leader must not be Esc or a count digit", () => {
    for (const leader of ["Esc", "5"]) {
      const { overrides, problems } = parseOverrides(`leader = "${leader}"\n`, "vim");
      expect(problems.map((p) => [p.severity, p.key])).toEqual([["error", "leader"]]);
      expect(overrides.leader).toBeUndefined();
    }
  });

  test("a TOML syntax error is one file-level problem", () => {
    const { problems } = parseOverrides(`[normal\n`, "vim");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ severity: "error", key: "" });
  });

  test("a missing file means no overrides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-keymaps-"));
    const loaded = await loadKeymapOverrides({ keymapsDir: dir }, "vim");
    expect(loaded).toEqual({
      file: join(dir, "vim.toml"),
      exists: false,
      overrides: { layers: {} },
      problems: [],
    });
  });
});

describe("validation", () => {
  test.each(KEYMAP_NAMES)("the built-in %s table has no conflicts", (name) => {
    expect(tableProblems(resolveTable(name))).toEqual([]);
  });

  test("vim with leader Space has no conflicts", () => {
    expect(tableProblems(resolveTable("vim", undefined, "Space"))).toEqual([]);
  });

  test("a binding that shadows a prefix is reported", () => {
    const loaded = parseOverrides(`[normal]\n"g" = "top"\n`, "vim");
    const problems = validateKeymap("vim", loaded);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.severity).toBe("warning");
    expect(problems[0]?.key).toBe('normal."g"');
    expect(problems[0]?.message).toStartWith("g (top) shadows g g (top), g s (view:search)");
    // The shorter binding wins in the engine.
    const e = new KeymapEngine({ keymap: "vim", overrides: loaded.overrides });
    expect(e.feed("g")).toEqual([{ action: "top", count: 1 }]);
  });

  test("a leader that collides with g reports each clash", () => {
    const problems = validateKeymap("vim", parseOverrides(`leader = "g"\n`, "vim"));
    expect(problems.filter((p) => p.severity === "error").map((p) => p.message)).toEqual([
      "g l is bound to both lyrics and view:liked",
      "g d is bound to both download and view:downloads",
      "g f is bound to both fixMatch and view:local",
    ]);
  });

  test("an unbind that matches nothing is a warning", () => {
    expect(validateKeymap("helix", parseOverrides(`unbind = ["F9"]\n`, "helix"))).toEqual([
      { severity: "warning", key: "unbind", message: "F9 isn't bound in the helix keymap" },
    ]);
  });

  test("validateKeymaps reads every keymap file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-keymaps-"));
    writeFileSync(join(dir, "vim.toml"), `[normal]\n"j" = "jump"\n`);
    writeFileSync(join(dir, "helix.toml"), `[normal]\n"C-n" = "down"\n`);
    const reports = await validateKeymaps({ keymapsDir: dir });
    expect(reports.map((r) => [r.name, r.exists, r.problems.length])).toEqual([
      ["default", false, 0],
      ["vim", true, 1],
      ["helix", true, 0],
    ]);
    expect(reports[1]?.problems[0]?.message).toBe('unknown action "jump"');
  });
});

test("wv config validate reports keymap problems and fails on errors", () => {
  const home = mkdtempSync(join(tmpdir(), "wv-cli-"));
  mkdirSync(join(home, "config", "wv", "keymaps"), { recursive: true });
  writeFileSync(join(home, "config", "wv", "keymaps", "vim.toml"), `[normal]\n"j" = "jump"\n`);
  const r = Bun.spawnSync(
    [
      process.execPath,
      resolve(import.meta.dir, "../../../../src/bin/wv.ts"),
      "--json",
      "config",
      "validate",
    ],
    {
      env: {
        ...(process.env as Record<string, string>),
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        NO_COLOR: "1",
      },
    },
  );
  expect(r.exitCode).toBe(1);
  const doc = JSON.parse(r.stdout.toString());
  expect(doc.valid).toBe(false);
  const vim = doc.keymaps.find((k: { name: string }) => k.name === "vim");
  expect(vim.problems).toEqual([
    { severity: "error", key: 'normal."j"', message: 'unknown action "jump"' },
  ]);
});
