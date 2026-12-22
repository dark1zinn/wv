import type { ArgsDef, CommandDef } from "citty";
import { renderNu } from "./nu.ts";
import { renderBash, renderFish, renderZsh } from "./scripts.ts";
import type { Shell } from "./shells.ts";
import { buildSpec, type CompletionSpec } from "./spec.ts";

const RENDER: Record<Shell, (spec: CompletionSpec) => string> = {
  bash: renderBash,
  zsh: renderZsh,
  fish: renderFish,
  nu: renderNu,
};

/** The completion script for `shell`, generated from the command tree under `root`. */
export async function completionScript(shell: Shell, root: CommandDef<ArgsDef>): Promise<string> {
  return RENDER[shell](await buildSpec(root));
}
