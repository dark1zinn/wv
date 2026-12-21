/** Text normalization for search and matching (PLAN §10). Normalized text is for comparison only, never display. */

/** Latin letters that have no Unicode decomposition but are commonly folded. */
const FOLD: Record<string, string> = {
  ß: "ss",
  ø: "o",
  æ: "ae",
  œ: "oe",
  ł: "l",
  đ: "d",
  ð: "d",
  þ: "th",
  ı: "i",
};
const FOLD_RE = /[ßøæœłđðþı]/g;
/** Combining diacritics attached to a Latin base letter. Other scripts keep their marks (й, が, ि …). */
const LATIN_DIACRITIC_RE = /(\p{Script=Latin})(?:(?=\p{Diacritic})\p{Mn})+/gu;
const APOSTROPHE_RE = /['’‘`´]/g;
const SEPARATOR_RE = /[^\p{L}\p{N}\p{M}]+/gu;

export function normalize(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(LATIN_DIACRITIC_RE, "$1")
    .normalize("NFC")
    .replace(FOLD_RE, (c) => FOLD[c] ?? c)
    .replace(APOSTROPHE_RE, "")
    .replace(SEPARATOR_RE, " ")
    .trim();
}

const NOISE =
  "official\\s+(?:music\\s+)?video|official\\s+(?:audio|visuali[sz]er)|audio|(?:official\\s+)?lyrics?(?:\\s+video)?|" +
  "visuali[sz]er|hd|hq|4k|(?:\\d{4}\\s+)?(?:digital(?:ly)?\\s+)?remaster(?:ed)?(?:\\s+\\d{4})?(?:\\s+version)?|" +
  "explicit|clean";
const BRACKET_NOISE_RE = new RegExp(`[(\\[]\\s*(?:${NOISE})\\s*[)\\]]`, "giu");
const BRACKET_FEAT_RE = /[([]\s*(?:feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]/giu;
const TRAILING_FEAT_RE = /\s(?:feat\.|ft\.|featuring)\s.*$/iu;
const SUFFIX_NOISE_RE =
  /\s[-–—]\s*(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?\s*$/iu;

/** Title for comparison: drops bracketed noise ("(Official Video)", "[Remastered 2011]"), "- Remastered" suffixes, feat. credits. */
export function normTitle(s: string): string {
  const stripped = s
    .normalize("NFKC")
    .replace(BRACKET_NOISE_RE, " ")
    .replace(BRACKET_FEAT_RE, " ")
    .replace(SUFFIX_NOISE_RE, "")
    .replace(TRAILING_FEAT_RE, "");
  const n = normalize(stripped);
  // A title that was nothing but noise still needs a comparable value.
  return n === "" ? normalize(s) : n;
}

export function normArtist(s: string): string {
  return normalize(s);
}

/** Case-insensitive except the " x " collaboration marker, so "Lil Nas X" survives. */
const ARTIST_SPLIT_RE =
  /\s*(?:[([]?\s*\b(?:[Ff](?:EAT|eat)\.?|[Ff][Tt]\.?|[Ff](?:EATURING|eaturing))(?=\s)|\b(?:[Ww]ith|WITH)(?=\s)|\s[x×](?=\s)|&|,|;)\s*/u;
const ARTIST_TRIM_RE = /^[\s()[\]]+|[\s()[\]]+$/g;

/** Split a credit like "A feat. B & C" into display names (original casing), deduplicated by normalized form. */
export function splitArtists(s: string): string[] {
  const out: string[] = [];
  const seen: Record<string, true> = {};
  for (const part of s.normalize("NFKC").split(ARTIST_SPLIT_RE)) {
    const name = part.replace(ARTIST_TRIM_RE, "");
    const key = normArtist(name);
    if (key === "" || seen[key]) continue;
    seen[key] = true;
    out.push(name);
  }
  return out;
}
