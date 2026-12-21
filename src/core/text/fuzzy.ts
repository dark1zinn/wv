import { normalize } from "./normalize.ts";

/** Fuzzy string similarity (0..1) for search ranking and track matching (PLAN §10). */

/** Indel similarity (rapidfuzz `ratio`): 2·LCS / (|a| + |b|), over code points. Inputs are compared as given. */
export function ratio(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const total = x.length + y.length;
  if (total === 0) return 1;
  if (x.length === 0 || y.length === 0) return 0;
  // Single-row LCS DP over the shorter string.
  const [long, short] = x.length >= y.length ? [x, y] : [y, x];
  const row = new Uint32Array(short.length + 1);
  for (const c of long) {
    let diag = 0;
    for (let j = 1; j <= short.length; j++) {
      const up = row[j]!;
      row[j] = c === short[j - 1] ? diag + 1 : Math.max(up, row[j - 1]!);
      diag = up;
    }
  }
  return (2 * row[short.length]!) / total;
}

function tokenSet(s: string): string[] {
  const n = normalize(s);
  return n === "" ? [] : [...new Set(n.split(" "))].sort();
}

/**
 * rapidfuzz-style token set ratio over normalized tokens: order- and duplicate-insensitive, and 1 when one side's
 * tokens are a subset of the other's. 0 when either side has no tokens.
 */
export function tokenSetRatio(a: string, b: string): number {
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const inB: Record<string, true> = {};
  for (const t of tb) inB[t] = true;
  const inA: Record<string, true> = {};
  for (const t of ta) inA[t] = true;
  const common = ta.filter((t) => inB[t]);
  const onlyA = ta.filter((t) => !inB[t]);
  const onlyB = tb.filter((t) => !inA[t]);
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
