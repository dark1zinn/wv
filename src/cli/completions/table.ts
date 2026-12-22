import { type Choice, type CompletionSpec, commands, type FlagSpec } from "./spec.ts";

/**
 * The spec as tab-separated rows for the bash, zsh and fish scripts, which look them up by key instead of parsing
 * anything at start-up. Command rows, keyed by the command path (`wv playlist`) or `@global`:
 *   s <name> <description>          subcommand
 *   f <flag> <ref> <description>    flag; ref "." for a switch, "-" for free text
 *   p <ref>                         positional, in order
 * Value rows, keyed by ref (`cfg:<key>` for `wv config set <key>`): `<value>` or `<value> <description>`.
 */

export interface Tables {
  commands: [key: string, rows: string[]][];
  values: [key: string, rows: string[]][];
}

/** Tabs and newlines would split a row. */
const field = (s: string) => s.replace(/\s+/g, " ").trim();

function flagRows(flags: FlagSpec[]): string[] {
  return flags.flatMap((f) => {
    const ref = f.values === undefined ? "." : f.values || "-";
    const desc = field(f.description);
    return [f.name, ...(f.short ? [f.short] : [])].map((n) => `f\t${n}\t${ref}\t${desc}`);
  });
}

const valueRows = (choices: Choice[]) =>
  choices.map((c) =>
    c.description ? `${field(c.value)}\t${field(c.description)}` : field(c.value),
  );

export function tables(spec: CompletionSpec): Tables {
  return {
    commands: [
      ...commands(spec).map((c): [string, string[]] => [
        c.path.join(" "),
        [
          ...c.subcommands.map((s) => `s\t${s.path.at(-1)}\t${field(s.description)}`),
          ...flagRows(c.flags),
          ...c.positionals.map((p) => `p\t${p.values || "."}`),
        ],
      ]),
      ["@global", flagRows(spec.globals)],
    ],
    values: [
      ...Object.entries(spec.values).map(([k, v]): [string, string[]] => [k, valueRows(v)]),
      ...Object.entries(spec.configValues).map(([k, v]): [string, string[]] => [
        `cfg:${k}`,
        valueRows(v),
      ]),
    ],
  };
}
