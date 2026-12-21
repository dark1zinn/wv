import type { Paths } from "../../core/paths.ts";
import { LEADER } from "./keys.ts";
import { type LoadedOverrides, loadKeymapOverrides } from "./load.ts";
import { type ResolvedTable, resolveTable, sameKeys, startsWith } from "./tables.ts";
import {
  KEYMAP_NAMES,
  type KeymapName,
  type KeymapOverrides,
  type KeymapProblem,
  LAYERS,
} from "./types.ts";

export interface KeymapReport {
  name: KeymapName;
  file: string;
  exists: boolean;
  /** Load problems (syntax, invalid keys, unknown actions) followed by conflicts in the merged table. */
  problems: KeymapProblem[];
}

const where = (layer: string, keys: readonly string[]) =>
  `${layer}.${JSON.stringify(keys.join(" "))}`;

/**
 * Conflicts in a merged table: one sequence bound to two actions in a layer, and a binding that shadows a
 * longer one (`g` bound while `g g` exists makes `g g` unreachable; the shorter binding wins in the engine).
 */
export function tableProblems(table: ResolvedTable): KeymapProblem[] {
  const out: KeymapProblem[] = [];
  for (const layer of LAYERS) {
    const bs = table[layer];
    bs.forEach((b, i) => {
      const dup = bs.findIndex((o) => sameKeys(o.keys, b.keys));
      if (dup !== i) {
        const first = bs[dup];
        if (first && first.action !== b.action)
          out.push({
            severity: "error",
            key: where(layer, b.keys),
            message: `${b.keys.join(" ")} is bound to both ${first.action} and ${b.action}`,
          });
        return;
      }
      const hidden = bs.filter((o) => o.keys.length > b.keys.length && startsWith(o.keys, b.keys));
      if (hidden.length > 0)
        out.push({
          severity: "warning",
          key: where(layer, b.keys),
          message: `${b.keys.join(" ")} (${b.action}) shadows ${hidden
            .map((o) => `${o.keys.join(" ")} (${o.action})`)
            .join(", ")}, which can't be reached`,
        });
    });
  }
  return out;
}

/** `unbind` entries that remove nothing are probably typos. */
function unusedUnbinds(name: KeymapName, overrides: KeymapOverrides): KeymapProblem[] {
  const base = resolveTable(name, { leader: overrides.leader, layers: {} });
  const out: KeymapProblem[] = [];
  for (const layer of LAYERS) {
    for (const seq of overrides.layers[layer]?.unbind ?? []) {
      const keys = seq.map((k) => (k === LEADER && base.leader ? base.leader : k));
      if (!base[layer].some((b) => startsWith(b.keys, keys)))
        out.push({
          severity: "warning",
          key: `${layer === "normal" ? "" : `${layer}.`}unbind`,
          message: `${seq.join(" ")} isn't bound in the ${name} keymap`,
        });
    }
  }
  return out;
}

/** Every problem for one keymap: what loading found plus conflicts after merging the overrides. */
export function validateKeymap(
  name: KeymapName,
  loaded: Pick<LoadedOverrides, "overrides" | "problems">,
): KeymapProblem[] {
  return [
    ...loaded.problems,
    ...unusedUnbinds(name, loaded.overrides),
    ...tableProblems(resolveTable(name, loaded.overrides)),
  ];
}

/** Validate the three keymaps with the user's override files (`wv config validate`). */
export async function validateKeymaps(paths: Pick<Paths, "keymapsDir">): Promise<KeymapReport[]> {
  return Promise.all(
    KEYMAP_NAMES.map(async (name) => {
      const loaded = await loadKeymapOverrides(paths, name);
      return {
        name,
        file: loaded.file,
        exists: loaded.exists,
        problems: validateKeymap(name, loaded),
      };
    }),
  );
}
