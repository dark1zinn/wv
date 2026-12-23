import { displaySeq } from "../keymap/index.ts";
import type { Store } from "./index.ts";
import { rank } from "./input.ts";

export interface HelpRow {
  keys: string;
  desc: string;
}

/**
 * Help overlay rows: the active keymap's raw table (duplicates kept) with selection-mode keys marked,
 * filtered by the help search query.
 */
export function helpRows(s: Store, query: string): HelpRow[] {
  const rows: HelpRow[] = s.engine.table().map((e) => ({
    keys: displaySeq(e.keys),
    desc: e.layer === "visual" ? `${e.description} (selection)` : e.description,
  }));
  return rank(rows, query, (r) => `${r.keys} ${r.desc}`);
}
