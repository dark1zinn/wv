import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ArgsDef, CommandDef } from "citty";
import { defineCommand } from "citty";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { completionScript } from "../../../src/cli/completions/index.ts";
import { SHELLS, type Shell } from "../../../src/cli/completions/shells.ts";
import { ARG_VALUES, buildSpec, commands } from "../../../src/cli/completions/spec.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { rootCommand } from "../../../src/cli/index.ts";
import { createOut, GLOBAL_FLAGS, parseGlobals } from "../../../src/cli/output.ts";
import { helpSubCommands } from "../../../src/cli/subcommands.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";

const WV = resolve(import.meta.dir, "../../../src/bin/wv.ts");
const dir = mkdtempSync(join(tmpdir(), "wv-completions-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: dir };
const ctx: CliContext = {
  globals: parseGlobals([]).globals,
  out: createOut(parseGlobals([]).globals),
  paths: resolvePaths({ env }),
  env,
  config: async () => defaultConfig,
};
const root = rootCommand(ctx);

type AnyCommand = CommandDef<ArgsDef>;
const value = async <T>(v: T | Promise<T> | (() => T | Promise<T>)): Promise<T> =>
  typeof v === "function" ? (v as () => T | Promise<T>)() : v;

/** The tree as citty and the hand dispatcher see it: command path → its flags. */
async function cittyTree(cmd: AnyCommand, path: string[], out: Map<string, string[]>) {
  const args = Object.entries((await value(cmd.args)) ?? {});
  out.set(
    path.join(" "),
    args.filter(([, d]) => d.type !== "positional").map(([name]) => `--${name}`),
  );
  const subs = cmd.subCommands ? await value(cmd.subCommands) : helpSubCommands(cmd);
  for (const [name, sub] of Object.entries(subs ?? {}))
    await cittyTree(await value(sub), [...path, name], out);
  return out;
}

const scripts = new Map<Shell, string>();
const files = new Map<Shell, string>();
beforeAll(async () => {
  for (const shell of SHELLS) {
    const script = await completionScript(shell, root);
    scripts.set(shell, script);
    // A module file named wv.nu can't export `extern "wv"`.
    const file = join(dir, `wv-completions.${shell}`);
    writeFileSync(file, script);
    files.set(shell, file);
  }
});

function run(argv: string[], extraEnv: Record<string, string> = {}) {
  const r = Bun.spawnSync(argv, { env: { ...process.env, ...env, ...extraEnv } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** Candidates the real shell offers after `words` ("" last: completing a new word). */
const QUERY: Record<Exclude<Shell, "nu">, (file: string, words: string[]) => string[]> = {
  bash: (file, words) =>
    lines(
      run([
        "bash",
        "--norc",
        "-c",
        'source "$1"; shift; COMP_WORDS=("$@"); COMP_CWORD=$(($# - 1)); _wv; printf "%s\\n" "${COMPREPLY[@]}"',
        "_",
        file,
        ...words,
      ]).out,
    ),
  // The completion system needs a terminal; stubbing its entry points runs the script's own logic in real zsh.
  zsh: (file, words) =>
    lines(
      run([
        "zsh",
        "-f",
        "-c",
        'compdef() { :; }; _describe() { print -rl -- "${(@P)4}"; }; compset() { :; }; _files() { print @files; }; source "$1"; shift; words=("$@"); CURRENT=$#; _wv',
        "_",
        file,
        ...words,
      ]).out,
    )
      .map((c) => c.replace(/(?<!\\):.*$/, "").replaceAll("\\:", ":"))
      // _describe filters by what was typed; the stub does not.
      .filter((c) => c.startsWith(words.at(-1)!)),
  fish: (file, words) =>
    lines(
      run([
        "fish",
        "--no-config",
        "-c",
        'source $argv[1]; complete -C "$argv[2]"',
        file,
        words.join(" "),
      ]).out,
    ).map((c) => c.split("\t")[0]!),
};

const lines = (s: string) => s.split("\n").filter(Boolean);

describe("the description", () => {
  test("has every command and flag of the citty tree", async () => {
    const spec = await buildSpec(root);
    const described = new Map(
      commands(spec).map((c) => [c.path.join(" "), c.flags.map((f) => f.name)]),
    );
    const tree = await cittyTree(root, ["wv"], new Map());
    for (const [path, flags] of tree) {
      expect(described.has(path)).toBe(true);
      for (const flag of flags) expect(described.get(path)).toContain(flag);
    }
  });

  test("every value attached by hand still names a real argument and a known list", async () => {
    const spec = await buildSpec(root);
    const byPath = new Map(commands(spec).map((c) => [c.path.join(" "), c]));
    for (const [arg, ref] of Object.entries(ARG_VALUES)) {
      const [, path, name] = /^(.*) (\S+)$/.exec(arg)!;
      const cmd = byPath.get(path!);
      expect(cmd, arg).toBeDefined();
      const flags = [...cmd!.flags, ...(path === "wv" ? spec.globals : [])].map((f) => f.name);
      const known = name!.startsWith("<") ? cmd!.positionals.map((p) => `<${p.name}>`) : flags;
      expect(known, arg).toContain(name!);
      if (!ref.startsWith("@")) expect(spec.values[ref], ref).toBeDefined();
    }
  });

  test("every global flag is one parseGlobals takes out of argv", () => {
    for (const g of GLOBAL_FLAGS) {
      const argv = [`--${g.name}`, ...(g.value ? [g.values?.[0] ?? "x"] : [])];
      expect(parseGlobals(argv).rest).toEqual([]);
      if (g.short) expect(parseGlobals([`-${g.short}`]).rest).toEqual([]);
    }
  });
});

describe("scripts", () => {
  test("name every command path and flag", async () => {
    const tree = await cittyTree(root, ["wv"], new Map());
    for (const shell of SHELLS) {
      const script = scripts.get(shell)!;
      for (const [path, flags] of tree) {
        // nu declares `extern "wv a b"`; the others list each command under its parent as a row.
        const name = path.split(" ").at(-1)!;
        if (shell === "nu") expect(script, path).toContain(`export extern "${path}" [`);
        else if (path !== "wv") expect(script, `${shell}: ${path}`).toContain(`s\t${name}\t`);
        for (const flag of flags)
          expect(script, `${shell}: ${path} ${flag}`).toContain(
            shell === "nu" ? `  ${flag}` : `f\t${flag}\t`,
          );
      }
      for (const g of GLOBAL_FLAGS) expect(script).toContain(`--${g.name}`);
    }
  });

  test("never run wv while being loaded", () => {
    for (const shell of SHELLS) {
      const calls = scripts
        .get(shell)!
        .split("\n")
        .filter((l) => /\bwv completions --playlists\b/.test(l) && !l.trim().startsWith("#"));
      // The one call fetches playlist names, inside a function body that runs on Tab.
      expect(calls.length, shell).toBe(1);
      expect(calls[0]!.startsWith(" "), shell).toBe(true);
    }
  });
});

const CASES: [words: string[], expected: string[]][] = [
  [["wv", "rep"], ["repeat"]],
  [
    ["wv", "play", "--source", ""],
    ["local", "ytmusic"],
  ],
  [
    ["wv", "-q", "repeat", ""],
    ["off", "one", "all", "cycle"],
  ],
  [["wv", "playlist", "link", "--mode", "push:y"], ["push:ytmusic"]],
  [
    ["wv", "config", "set", "ui.keymap", ""],
    ["default", "vim", "helix"],
  ],
  [["wv", "config", "get", "library.fo"], ["library.format"]],
  [["wv", "daemon", "logs", "--fo"], ["--follow"]],
  [["wv", "--color", "ne"], ["never"]],
  [
    ["wv", "completions", ""],
    ["bash", "zsh", "fish", "nu"],
  ],
];

for (const shell of ["bash", "zsh", "fish"] as const) {
  test.skipIf(!Bun.which(shell))(`${shell} offers the right candidates`, () => {
    for (const [words, expected] of CASES) {
      const got = QUERY[shell](files.get(shell)!, words);
      // fish matches fuzzily too; what counts is that the expected ones are there and nothing unrelated leads.
      expect(got.slice(0, expected.length).toSorted(), words.join(" ")).toEqual(
        expected.toSorted(),
      );
    }
  });
}

test.skipIf(!Bun.which("bash"))(
  "bash completes --flag=value and mirror:service split by bash",
  () => {
    const q = (words: string[]) => QUERY.bash(files.get("bash")!, words);
    // bash hands over "--source", "=", "lo" and replaces only the last piece.
    expect(q(["wv", "play", "--source", "=", "lo"])).toEqual(["local"]);
    expect(q(["wv", "playlist", "link", "--mode", "mirror", ":", "sp"])).toEqual(["spotify"]);
  },
);

test.skipIf(!Bun.which("nu"))("nu loads the module and completes config values by key", () => {
  const r = run([
    "nu",
    "--no-config-file",
    "-c",
    `source ${JSON.stringify(files.get("nu"))}; use ${JSON.stringify(files.get("nu"))} *; print ((scope externs | where name =~ "^wv" | length) > 30); print (nu-complete wv config-value "wv config set ui.icons a" | str join ",")`,
  ]);
  expect(r.err).toBe("");
  expect(lines(r.out)).toEqual(["true", "nerd,unicode,ascii"]);
});

describe("descriptions with shell syntax in them", () => {
  const nasty = `it's "quoted" [brackets] {braces} (parens) a:b $(touch PWNED) \`x\` \\n; # end`;
  const tricky = defineCommand({
    meta: { name: "wv", description: nasty },
    subCommands: {
      "sub-cmd": defineCommand({
        meta: { description: nasty },
        args: {
          flag: { type: "string", description: nasty },
          shape: { type: "enum", options: ["a:b", "it's"], description: nasty },
        },
      }),
    },
  });
  const pwned = join(dir, "PWNED");

  for (const shell of ["bash", "zsh", "fish"] as const) {
    test.skipIf(!Bun.which(shell))(`${shell} keeps them as text`, async () => {
      const file = join(dir, `tricky.${shell}`);
      writeFileSync(file, await completionScript(shell, tricky));
      const got = QUERY[shell](file, ["wv", "sub-cmd", "--shape", ""]);
      expect(got.toSorted()).toEqual(["a:b", shell === "bash" ? "it\\'s" : "it's"]);
      if (shell === "fish") {
        const r = run([
          "fish",
          "--no-config",
          "-c",
          'source $argv[1]; complete -C "wv sub-cmd --f"',
          file,
        ]);
        expect(r.out).toBe(`--flag\t${nasty}\n`);
      }
      expect(await Bun.file(pwned).exists()).toBe(false);
    });
  }

  test.skipIf(!Bun.which("nu"))("nu keeps them as text", async () => {
    const file = join(dir, "tricky-completions.nu");
    writeFileSync(file, await completionScript("nu", tricky));
    const r = run([
      "nu",
      "--no-config-file",
      "-c",
      `use ${JSON.stringify(file)} *; print (scope externs | where name == "wv sub-cmd" | get description.0)`,
    ]);
    expect(r.err).toBe("");
    expect(r.out.trim()).toBe(nasty);
    expect(await Bun.file(pwned).exists()).toBe(false);
  });
});

describe("wv completions", () => {
  test("an unknown shell is a usage error", () => {
    const r = run([process.execPath, WV, "completions", "tcsh"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
  });

  describe("--playlists", () => {
    let daemon: FakeDaemon;
    beforeAll(async () => {
      daemon = await startFakeDaemon();
    });
    afterAll(() => daemon.close());

    test("lists group and playlist names from a running daemon", async () => {
      // The fake daemon runs in this process: a synchronous spawn would starve it.
      const p = Bun.spawn(
        [process.execPath, WV, "--socket", daemon.socket, "completions", "--playlists"],
        { env: { ...process.env, ...env }, stdout: "pipe" },
      );
      expect(await p.exited).toBe(0);
      const names = lines(await new Response(p.stdout).text());
      expect(names.length).toBeGreaterThan(0);
      for (const g of daemon.state.lib.groups) expect(names).toContain(g.name);
      for (const p of daemon.state.lib.playlists) expect(names).toContain(p.view.name);
    });

    test("prints nothing and starts nothing without a daemon", async () => {
      const socket = join(dir, "none.sock");
      const r = run([process.execPath, WV, "--socket", socket, "completions", "--playlists"]);
      expect(r).toEqual({ code: 0, out: "", err: "" });
      expect(await Bun.file(socket).exists()).toBe(false);
    });
  });
});
