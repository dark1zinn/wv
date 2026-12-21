import { join } from "node:path";
import type { Paths } from "../../core/paths.ts";
import { isActionId } from "./actions.ts";
import { LEADER, parseKey, parseSeq } from "./keys.ts";
import { sameKeys } from "./tables.ts";
import {
  type Binding,
  type Key,
  type KeymapName,
  type KeymapOverrides,
  type KeymapProblem,
  LAYERS,
  type Layer,
  type LayerOverride,
} from "./types.ts";

export interface LoadedOverrides {
  file: string;
  exists: boolean;
  overrides: KeymapOverrides;
  /** Entries with problems are skipped; the rest still apply. */
  problems: KeymapProblem[];
}

/** `~/.config/wv/keymaps/<name>.toml` (PLAN §13, §17.4). */
export function keymapFile(paths: Pick<Paths, "keymapsDir">, name: KeymapName): string {
  return join(paths.keymapsDir, `${name}.toml`);
}

const isTable = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parse an override file:
 * ```toml
 * leader = " "            # vim only
 * unbind = ["x"]          # NORMAL keys to drop (a prefix drops its whole group)
 * [normal]
 * "C-n" = "down"
 * "<leader> w" = "lyrics"
 * [visual]                # selection-mode keys (VISUAL / SELECT)
 * "r" = "remove"
 * unbind = ["L"]
 * ```
 * Never throws: invalid entries become problems and are skipped.
 */
export function parseOverrides(
  text: string,
  name: KeymapName,
): { overrides: KeymapOverrides; problems: KeymapProblem[] } {
  const overrides: KeymapOverrides = { layers: {} };
  const problems: KeymapProblem[] = [];
  const error = (key: string, message: string) =>
    problems.push({ severity: "error", key, message });
  const warn = (key: string, message: string) =>
    problems.push({ severity: "warning", key, message });

  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (e) {
    error("", (e as Error).message);
    return { overrides, problems };
  }
  if (!isTable(raw)) return { overrides, problems };

  const layerOf = (layer: Layer): LayerOverride => {
    let o = overrides.layers[layer];
    if (!o) {
      o = { bind: [], unbind: [] };
      overrides.layers[layer] = o;
    }
    return o;
  };

  const seqOrProblem = (where: string, s: string, layer: Layer): Key[] | null => {
    const keys = parseSeq(s);
    if (!keys) {
      error(where, `invalid key sequence "${s}" (separate keys with spaces, e.g. "g g", "C-n")`);
      return null;
    }
    if (keys.includes(LEADER) && name !== "vim") {
      error(where, `the ${name} keymap has no leader; only vim uses <leader>`);
      return null;
    }
    if (layer === "visual" && keys.length !== 1) {
      error(where, "selection-mode keys must be single keys");
      return null;
    }
    return keys;
  };

  const readUnbind = (where: string, value: unknown, layer: Layer) => {
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      error(where, "expected a list of key sequences");
      return;
    }
    value.forEach((s, i) => {
      const keys = seqOrProblem(`${where}[${i}]`, s, layer);
      if (keys) layerOf(layer).unbind.push(keys);
    });
  };

  for (const [k, value] of Object.entries(raw)) {
    if (k === "leader") {
      const leader = typeof value === "string" ? parseKey(value) : null;
      if (!leader) error("leader", 'expected a single key such as "Space" or ","');
      else if (leader === "Esc" || /^[0-9]$/.test(leader))
        error("leader", `${leader} can't be the leader (Esc cancels, digits are counts)`);
      else if (name !== "vim") warn("leader", `only the vim keymap has a leader (ignored)`);
      else overrides.leader = leader;
    } else if (k === "unbind") {
      readUnbind("unbind", value, "normal");
    } else if ((LAYERS as readonly string[]).includes(k)) {
      const layer = k as Layer;
      if (!isTable(value)) {
        error(layer, "expected a table of key = action");
        continue;
      }
      const seen: Binding[] = [];
      for (const [seq, action] of Object.entries(value)) {
        const where = `${layer}.${JSON.stringify(seq)}`;
        if (seq === "unbind") {
          readUnbind(`${layer}.unbind`, action, layer);
          continue;
        }
        if (typeof action !== "string" || !isActionId(action)) {
          error(where, `unknown action ${JSON.stringify(action)}`);
          continue;
        }
        const keys = seqOrProblem(where, seq, layer);
        if (!keys) continue;
        const dup = seen.find((b) => sameKeys(b.keys, keys));
        if (dup && dup.action !== action)
          error(where, `${keys.join(" ")} is bound to both ${dup.action} and ${action}`);
        else if (dup) warn(where, `${keys.join(" ")} is bound to ${action} twice`);
        const b = { keys, action };
        seen.push(b);
        layerOf(layer).bind.push(b);
      }
    } else {
      warn(k, "unknown key (ignored)");
    }
  }
  return { overrides, problems };
}

/** Load the user's override file for `name`; a missing file means no overrides. */
export async function loadKeymapOverrides(
  paths: Pick<Paths, "keymapsDir">,
  name: KeymapName,
): Promise<LoadedOverrides> {
  const file = keymapFile(paths, name);
  const f = Bun.file(file);
  if (!(await f.exists())) return { file, exists: false, overrides: { layers: {} }, problems: [] };
  return { file, exists: true, ...parseOverrides(await f.text(), name) };
}
