import type { CompletionSpec } from "./spec.ts";
import { type Tables, tables } from "./table.ts";
import WALKER from "./walker.sh" with { type: "text" };
import BASH from "./wv.bash" with { type: "text" };
import FISH from "./wv.fish" with { type: "text" };
import ZSH from "./wv.zsh" with { type: "text" };

/** bash, zsh and fish: the spec as lookup functions, then the static script that walks the words with them. */

const sh = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const fish = (s: string) => `'${s.replace(/[\\']/g, "\\$&")}'`;

function shLookup(name: string, entries: Tables["commands"]): string {
  const cases = entries
    .filter(([, rows]) => rows.length > 0)
    .map(
      ([key, rows]) =>
        `    ${sh(key)})\n      printf '%s\\n' ${rows.map(sh).join(" \\\n        ")}\n      ;;`,
    );
  return `${name}() {\n  case $1 in\n${cases.join("\n")}\n  esac\n}`;
}

function fishLookup(name: string, entries: Tables["commands"]): string {
  const cases = entries
    .filter(([, rows]) => rows.length > 0)
    .map(
      ([key, rows]) =>
        `        case ${fish(key)}\n            printf '%s\\n' ${rows.map(fish).join(" \\\n                ")}`,
    );
  return `function ${name}\n    switch $argv[1]\n${cases.join("\n")}\n    end\nend`;
}

function posix(spec: CompletionSpec, glue: string): string {
  const t = tables(spec);
  return [shLookup("_wv_spec", t.commands), shLookup("_wv_values", t.values), WALKER, glue].join(
    "\n\n",
  );
}

export const renderBash = (spec: CompletionSpec) =>
  `# bash completion for wv\n\n${posix(spec, BASH)}`;

export const renderZsh = (spec: CompletionSpec) => `#compdef wv\n\n${posix(spec, ZSH)}`;

export function renderFish(spec: CompletionSpec): string {
  const t = tables(spec);
  return [
    "# fish completion for wv",
    fishLookup("__wv_spec", t.commands),
    fishLookup("__wv_values", t.values),
    FISH,
  ].join("\n\n");
}
