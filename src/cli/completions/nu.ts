import { type CompletionSpec, commands, type FlagSpec, type ValueRef } from "./spec.ts";

/**
 * Nushell: a module of `extern` signatures, one per command, with custom completers for the values. Externs also
 * make nu check flags, so every one carries the global flags and ends in a rest parameter.
 */

const str = (s: string) => JSON.stringify(s);
const comment = (s: string) => (s ? `  # ${s.replace(/\s+/g, " ").trim()}` : "");
const completer = (ref: string) => str(`nu-complete wv ${ref}`);

/** Type and completer of an argument taking `ref`. */
function typeOf(ref: ValueRef | undefined): string {
  if (ref === "@files") return "path";
  if (!ref) return "string";
  return `string@${completer(ref.replace(/^@/, ""))}`;
}

function flagLine(f: FlagSpec): string {
  const short = f.short ? `(${f.short})` : "";
  const type = f.values === undefined ? "" : `: ${typeOf(f.values)}`;
  return `  ${f.name}${short}${type}${comment(f.description)}`;
}

const CONFIG_VALUE = `def "nu-complete wv config-value" [context: string] {
  let words = ($context | split row " " | where $it != "")
  let rest = ($words | skip until {|w| $w == "set" } | skip 1)
  let key = if ($rest | is-empty) { "" } else { $rest | first }
  $CONFIG_VALUES | where key == $key | get values | flatten
}`;

// Playlist names come from a running daemon; `wv completions --playlists` never starts one.
const PLAYLISTS = `def "nu-complete wv playlists" [] {
  try { ^wv completions --playlists | complete | get stdout | lines } catch { [] }
}`;

export function renderNu(spec: CompletionSpec): string {
  const out = ["# nushell completion for wv", "", PLAYLISTS, ""];
  for (const [ref, choices] of Object.entries(spec.values)) {
    const rows = choices.map((c) => `[${str(c.value)} ${str(c.description)}]`).join(" ");
    out.push(`def ${completer(ref)} [] { [[value description]; ${rows}] }`);
  }
  const configRows = Object.entries(spec.configValues)
    .map(([key, choices]) => `  [${str(key)} [${choices.map((c) => str(c.value)).join(" ")}]]`)
    .join("\n");
  out.push("", `const CONFIG_VALUES = [[key values];\n${configRows}\n]`, "", CONFIG_VALUE);

  for (const cmd of commands(spec)) {
    const flags = [...cmd.flags, ...spec.globals];
    // A positional can't share a name with a flag (`--dry-run` is `$dry_run`) or the rest parameter.
    const taken = new Set(["rest", ...flags.map((f) => f.name.slice(2).replaceAll("-", "_"))]);
    const params = [
      ...cmd.positionals.map((p) => {
        let name = p.name.replace(/\W/g, "_");
        if (taken.has(name)) name += "_arg";
        return `  ${name}?: ${typeOf(p.values)}${comment(p.description)}`;
      }),
      ...flags.map(flagLine),
      "  ...rest: string",
    ];
    out.push(
      "",
      comment(cmd.description).trimStart(),
      `export extern ${str(cmd.path.join(" "))} [`,
      ...params,
      "]",
    );
  }
  return out.join("\n");
}
