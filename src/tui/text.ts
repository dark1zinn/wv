/**
 * Width-aware text helpers for the TUI. Widths are terminal cells (`Bun.stringWidth`: wide CJK = 2, combining marks
 * = 0), and cuts happen on grapheme boundaries so emoji and accented letters never split.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ELLIPSIS = "…";

/**
 * Hangul fillers are invisible but terminals and OpenTUI disagree on their width (0, 1 or 2 cells), so a title made
 * of them (a common "blank name" trick) would shift every column after it: they become plain spaces.
 */
const FILLERS = /[\u115f\u1160\u3164\uffa0]+/g;
/** Zero-width spaces, direction marks and bidi overrides: no cell of their own, or they reorder the row. ZWJ stays (emoji sequences). */
const INVISIBLE =
  /[\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\p{Cc}/gu;

/**
 * `s` as it may reach a one-line cell: every character takes the cells `Bun.stringWidth` says it takes. A run of
 * fillers becomes one space (a title of 100 fillers is blank, not 100 cells of nothing); controls go.
 */
export function cells(s: string): string {
  return s.replace(FILLERS, " ").replace(INVISIBLE, "");
}

/** The longest prefix of `s` that fits in `w` cells, and its width. */
function head(s: string, w: number): [string, number] {
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(s)) {
    const cw = Bun.stringWidth(segment);
    if (used + cw > w) break;
    out += segment;
    used += cw;
  }
  return [out, used];
}

/** The longest suffix of `s` that fits in `w` cells. */
function tail(s: string, w: number): string {
  const parts = Array.from(segmenter.segment(s), (x) => x.segment);
  let out = "";
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const cw = Bun.stringWidth(parts[i]!);
    if (used + cw > w) break;
    out = parts[i] + out;
    used += cw;
  }
  return out;
}

/** Cut `s` to at most `w` cells, ending in `…` when it was cut. */
export function truncEnd(s: string, w: number): string {
  if (w <= 0) return "";
  s = cells(s);
  if (Bun.stringWidth(s) <= w) return s;
  return head(s, w - 1)[0] + ELLIPSIS;
}

/** The first `w` cells of `s`, cut without a mark (text at the edge of the screen). */
export function takeCells(s: string, w: number): string {
  return w <= 0 ? "" : head(cells(s), w)[0];
}

/** `s` without its first `w` cells; a wide character cut in half leaves a space. */
export function skipCells(s: string, w: number): string {
  let used = 0;
  let out = "";
  for (const { segment } of segmenter.segment(cells(s))) {
    if (used >= w) out += segment;
    else {
      used += Bun.stringWidth(segment);
      if (used > w) out += " ";
    }
  }
  return out;
}

/** Cut `s` to at most `w` cells by replacing its middle with `…`, so a path keeps its root and file name. */
export function truncMiddle(s: string, w: number): string {
  if (w <= 0) return "";
  s = cells(s);
  if (Bun.stringWidth(s) <= w) return s;
  if (w === 1) return ELLIPSIS;
  const room = w - 1;
  // The end of a path (the file name) tells more than its start: give it the odd cell.
  const [start, used] = head(s, Math.floor(room / 2));
  return start + ELLIPSIS + tail(s, room - used);
}

/** `s` truncated (with `…`) or right-padded with spaces to exactly `w` cells. */
export function pad(s: string, w: number): string {
  const t = truncEnd(s, w);
  return t + " ".repeat(Math.max(0, w - Bun.stringWidth(t)));
}

/** `s` truncated (with `…`) or left-padded with spaces to exactly `w` cells (numbers, times). */
export function padL(s: string | number, w: number): string {
  const t = truncEnd(String(s), w);
  return " ".repeat(Math.max(0, w - Bun.stringWidth(t))) + t;
}

/** `1 track`, `12 tracks`. */
export function tracks(n: number): string {
  return `${n} ${n === 1 ? "track" : "tracks"}`;
}

/** A duration in at most 5 cells for list columns: `m:ss`, `mm:ss`, then `2h22m` from one hour. */
export function fmtDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (total < 3600) return fmtTime(ms);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  return h < 10 ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`;
}

/** `m:ss`, or `h:mm:ss` from one hour. Negative and non-finite values show as 0:00. */
export function fmtTime(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const s = String(total % 60).padStart(2, "0");
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Long durations for list footers: `42 min`, `1 h 5 min` (rounded to the minute). */
export function fmtLong(ms: number): string {
  const min = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 60_000) : 0;
  return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
}

const WORD_BREAK = /[\s\-_/.,:;()[\]'"&]/;

/**
 * Whether `fuzzy(query, text) > 0`, for lowercased `query` and `text`: the list filter's hot path (100k rows per key),
 * where `indexOf` beats scoring every character.
 */
export function fuzzyHas(query: string, text: string): boolean {
  let at = 0;
  for (const ch of query) {
    at = text.indexOf(ch, at);
    if (at < 0) return false;
    at += ch.length;
  }
  return true;
}

/**
 * Fuzzy match score of `query` in `text` (filter `/` and the command palette): a case-insensitive subsequence match
 * scores > 0, anything else 0. Each matched character scores 1, or 3 right after the previous match; a match at a
 * word start (text start or after a separator) adds 2. An empty query matches everything with 1. Same scoring as
 * the demo, with more word separators than its space.
 */
export function fuzzy(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const s = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let last = -2;
  for (let j = 0; j < s.length && qi < q.length; j++) {
    if (s[j] !== q[qi]) continue;
    score += j === last + 1 ? 3 : 1;
    if (j === 0 || WORD_BREAK.test(s[j - 1]!)) score += 2;
    last = j;
    qi++;
  }
  return qi === q.length ? score : 0;
}

/**
 * Word-wrap `text` to lines of at most `w` cells (toasts, help). Words longer than a line are split; explicit
 * newlines start a new line. Runs of spaces collapse.
 */
export function wrapWords(text: string, w: number): string[] {
  if (w <= 0) return [];
  const out: string[] = [];
  for (const para of text.split("\n")) {
    const start = out.length;
    let line = "";
    let lineW = 0;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let rest = word;
      let restW = Bun.stringWidth(rest);
      if (lineW > 0 && lineW + 1 + restW <= w) {
        line += ` ${rest}`;
        lineW += 1 + restW;
        continue;
      }
      if (lineW > 0) out.push(line);
      while (restW > w) {
        let [piece, pw] = head(rest, w);
        // A grapheme wider than the line (a CJK character at w = 1) still has to go somewhere.
        if (!piece) {
          piece = segmenter.segment(rest)[Symbol.iterator]().next().value!.segment;
          pw = Bun.stringWidth(piece);
        }
        out.push(piece);
        rest = rest.slice(piece.length);
        restW -= pw;
      }
      line = rest;
      lineW = restW;
    }
    // A blank paragraph is a blank line; a split that used up the last word leaves nothing more.
    if (line || out.length === start) out.push(line);
  }
  return out;
}
