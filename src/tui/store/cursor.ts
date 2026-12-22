import type { Row } from "../views/types.ts";

/**
 * Per-view cursor (DemoSpec §7.5): the cursor row, the first visible row and the selection anchor. Indices are into
 * the view's visible (filtered) rows. Pure helpers; the store owns the instances.
 */
export interface Cursor {
  cur: number;
  top: number;
  /** Selection is [min(anchor, cur), max(anchor, cur)] when set. */
  anchor: number | null;
}

export const newCursor = (): Cursor => ({ cur: 0, top: 0, anchor: null });

export const selectable = (r: Row | undefined): boolean => r !== undefined && r.type !== "header";

export function firstSelectable(rows: readonly Row[]): number {
  const i = rows.findIndex(selectable);
  return i < 0 ? 0 : i;
}

export function lastSelectable(rows: readonly Row[]): number {
  for (let i = rows.length - 1; i >= 0; i--) if (selectable(rows[i])) return i;
  return 0;
}

/** Move `n` selectable rows (negative: up) from `cur`, stepping over headers; stops at the ends. */
export function step(rows: readonly Row[], cur: number, n: number): number {
  if (rows.length === 0) return 0;
  let at = snap(rows, cur);
  const dir = Math.sign(n);
  for (let left = Math.abs(n); left > 0; left--) {
    let j = at + dir;
    while (j >= 0 && j < rows.length && !selectable(rows[j])) j += dir;
    if (j < 0 || j >= rows.length) break;
    at = j;
  }
  return at;
}

/** The cursor clamped into range and moved off a header (down first, then up). */
export function snap(rows: readonly Row[], cur: number): number {
  if (rows.length === 0) return 0;
  const c = Math.max(0, Math.min(rows.length - 1, cur));
  if (selectable(rows[c])) return c;
  for (let j = c + 1; j < rows.length; j++) if (selectable(rows[j])) return j;
  for (let j = c - 1; j >= 0; j--) if (selectable(rows[j])) return j;
  return c;
}

/** Keep the cursor and the anchor on the rows they were on, by id; one whose row is gone keeps its place. */
export function follow(c: Cursor, before: readonly Row[], after: readonly Row[]): void {
  const moved = (at: number): number => {
    const r = before[snap(before, at)];
    if (!r || r.type === "header") return at;
    const i = after.findIndex((x) => x.type !== "header" && x.id === r.id);
    return i < 0 ? at : i;
  };
  c.cur = moved(c.cur);
  if (c.anchor !== null) c.anchor = moved(c.anchor);
}

/** Selected row indices: the anchor range, or just the cursor row. Headers are left out. */
export function selection(rows: readonly Row[], c: Cursor): number[] {
  const lo = c.anchor === null ? c.cur : Math.min(c.anchor, c.cur);
  const hi = c.anchor === null ? c.cur : Math.max(c.anchor, c.cur);
  const out: number[] = [];
  for (let i = Math.max(0, lo); i <= Math.min(rows.length - 1, hi); i++)
    if (selectable(rows[i])) out.push(i);
  return out;
}

/** Scroll so the cursor is inside a window of `h` rows. */
export function keepVisible(c: Cursor, h: number, total: number): void {
  if (h <= 0) return;
  if (c.cur < c.top) c.top = c.cur;
  else if (c.cur >= c.top + h) c.top = c.cur - h + 1;
  c.top = Math.max(0, Math.min(c.top, Math.max(0, total - h)));
}
