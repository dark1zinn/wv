/** LRC parser (PLAN §21, §26): synced lyrics text → timed lines for the lyrics view. */

export interface LrcLine {
  /** Where the line starts, after the file's `[offset:]` (never negative). */
  atMs: number;
  /** Empty for an instrumental gap (a timestamp with no words). */
  text: string;
}

/** `[mm:ss]`, `[mm:ss.x…]` or `[mm:ss:xx]`; minutes may exceed 59. */
const TIME = /^\[(\d+):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
/** Any other leading `[tag:value]`. */
const TAG = /^\[([a-z#]+):([^\]]*)\]/i;
/** Enhanced LRC word timings inside a line. */
const WORD_TIME = /<\d+:\d{1,2}(?:[.:]\d{1,3})?>/g;

function fractionMs(digits: string | undefined): number {
  if (!digits) return 0;
  // ".5" is half a second, ".05" 50 ms, ".005" 5 ms.
  return Math.round(Number(digits) * 10 ** (3 - digits.length));
}

/**
 * Timed lines sorted by start (stable for equal times). A line with several timestamps (a repeated chorus) appears
 * once per timestamp; metadata tags and lines without a timestamp are dropped. `[offset:+ms]` makes lines appear
 * sooner, as the LRC format defines.
 */
export function parseLrc(text: string): LrcLine[] {
  let offsetMs = 0;
  const lines: LrcLine[] = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    let rest = raw.trim();
    const times: number[] = [];
    for (;;) {
      const t = TIME.exec(rest);
      if (t) {
        times.push(Number(t[1]) * 60_000 + Number(t[2]) * 1000 + fractionMs(t[3]));
        rest = rest.slice(t[0].length).trimStart();
        continue;
      }
      const tag = times.length === 0 ? TAG.exec(rest) : null;
      if (tag) {
        if (tag[1]!.toLowerCase() === "offset") {
          const n = Number.parseInt(tag[2]!.trim(), 10);
          if (Number.isFinite(n)) offsetMs = n;
        }
        rest = rest.slice(tag[0].length).trimStart();
        continue;
      }
      break;
    }
    if (times.length === 0) continue;
    const words = rest.replace(WORD_TIME, "").replace(/\s+/g, " ").trim();
    for (const at of times) lines.push({ atMs: at, text: words });
  }
  // The offset applies to the whole file wherever the tag appears.
  for (const l of lines) l.atMs = Math.max(0, l.atMs - offsetMs);
  return lines.sort((a, b) => a.atMs - b.atMs);
}
