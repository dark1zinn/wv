import { normalize } from "./normalize.ts";

/** Fuzzy string similarity (0..1) for search ranking and track matching (PLAN §10). */

/** Code points as numbers: the DP compares them several times faster than one-character strings, and search scores hundreds of candidates per query. */
function codePoints(s: string): Uint32Array {
  const out = new Uint32Array(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i)!;
    out[n++] = c;
    if (c > 0xffff) i++;
  }
  return out.subarray(0, n);
}

/** Indel similarity (rapidfuzz `ratio`): 2·LCS / (|a| + |b|), over code points. Inputs are compared as given. */
export function ratio(a: string, b: string): number {
  const x = codePoints(a);
  const y = codePoints(b);
  const total = x.length + y.length;
  if (total === 0) return 1;
  if (x.length === 0 || y.length === 0) return 0;
  const [long, short] = x.length >= y.length ? [x, y] : [y, x];
  if (short.length <= 32) return (2 * lcs32(long, short)) / total;
  // Single-row LCS DP over the shorter string.
  const row = new Uint32Array(short.length + 1);
  for (let i = 0; i < long.length; i++) {
    const c = long[i]!;
    let diag = 0;
    let left = 0;
    for (let j = 1; j <= short.length; j++) {
      const up = row[j]!;
      left = c === short[j - 1] ? diag + 1 : up > left ? up : left;
      row[j] = left;
      diag = up;
    }
  }
  return (2 * row[short.length]!) / total;
}

/** lcs32's position masks for ASCII code points; zeroed again after each call. */
const asciiMasks = new Int32Array(128);

/** LCS length when `short` fits one 32-bit word: Hyyrö's bit-parallel algorithm, one step per code point of `long`. */
function lcs32(long: Uint32Array, short: Uint32Array): number {
  let other: Map<number, number> | null = null;
  for (let j = 0; j < short.length; j++) {
    const c = short[j]!;
    if (c < 128) asciiMasks[c] = asciiMasks[c]! | (1 << j);
    else (other ??= new Map()).set(c, (other.get(c) ?? 0) | (1 << j));
  }
  let s = -1 >>> 0;
  for (let i = 0; i < long.length; i++) {
    const c = long[i]!;
    const m = c < 128 ? asciiMasks[c]! : (other?.get(c) ?? 0);
    const u = (s & m) >>> 0;
    s = ((s + u) | (s - u)) >>> 0;
  }
  for (let j = 0; j < short.length; j++) if (short[j]! < 128) asciiMasks[short[j]!] = 0;
  // Each zero bit among the low `short.length` bits is one matched position.
  let lcs = 0;
  const unset = ~s & (short.length === 32 ? -1 : (1 << short.length) - 1);
  for (let v = unset; v !== 0; v &= v - 1) lcs++;
  return lcs;
}

/** Sorted unique tokens of the normalized text. */
function tokenSet(s: string): string[] {
  const n = normalize(s);
  if (n === "") return [];
  const t = n.split(" ").sort();
  let w = 1;
  for (let i = 1; i < t.length; i++) if (t[i] !== t[w - 1]) t[w++] = t[i]!;
  t.length = w;
  return t;
}

/**
 * rapidfuzz-style token set ratio over normalized tokens: order- and duplicate-insensitive, and 1 when one side's
 * tokens are a subset of the other's. 0 when either side has no tokens.
 */
export function tokenSetRatio(a: string, b: string): number {
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  // Both are sorted: one merge pass splits them into shared and one-sided tokens.
  const common: string[] = [];
  const onlyA: string[] = [];
  const onlyB: string[] = [];
  let i = 0;
  let j = 0;
  while (i < ta.length && j < tb.length) {
    const x = ta[i]!;
    const y = tb[j]!;
    if (x === y) {
      common.push(x);
      i++;
      j++;
    } else if (x < y) {
      onlyA.push(x);
      i++;
    } else {
      onlyB.push(y);
      j++;
    }
  }
  while (i < ta.length) onlyA.push(ta[i++]!);
  while (j < tb.length) onlyB.push(tb[j++]!);
  if (common.length > 0 && (onlyA.length === 0 || onlyB.length === 0)) return 1;
  const sect = common.join(" ");
  const ab = onlyA.join(" ");
  const ba = onlyB.join(" ");
  const sectAb = sect === "" ? ab : `${sect} ${ab}`;
  const sectBa = sect === "" ? ba : `${sect} ${ba}`;
  const best = ratio(sectAb, sectBa);
  return sect === "" ? best : Math.max(best, ratio(sect, sectAb), ratio(sect, sectBa));
}

/** Jaro-Winkler similarity (prefix scale 0.1, prefix ≤ 4) over code points. Inputs are compared as given. */
export function jaroWinkler(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  if (x.length === 0 && y.length === 0) return 1;
  if (x.length === 0 || y.length === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(x.length, y.length) / 2) - 1);
  const xMatched = new Uint8Array(x.length);
  const yMatched = new Uint8Array(y.length);
  let matches = 0;
  for (let i = 0; i < x.length; i++) {
    const end = Math.min(i + window + 1, y.length);
    for (let j = Math.max(0, i - window); j < end; j++) {
      if (yMatched[j] || x[i] !== y[j]) continue;
      xMatched[i] = 1;
      yMatched[j] = 1;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < x.length; i++) {
    if (!xMatched[i]) continue;
    while (!yMatched[k]) k++;
    if (x[i] !== y[k]) transpositions++;
    k++;
  }
  const m = matches;
  const jaro = (m / x.length + m / y.length + (m - transpositions / 2) / m) / 3;
  let prefix = 0;
  while (prefix < 4 && prefix < x.length && prefix < y.length && x[prefix] === y[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}
