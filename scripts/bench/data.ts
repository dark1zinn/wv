import type { Database } from "bun:sqlite";
import { nullLogger } from "../../src/core/log.ts";
import { openDb } from "../../src/db/index.ts";
import { insertProviderTrack, upsertScannedFile } from "../../src/db/repo/library.ts";
import { putCachedStream, upsertLink } from "../../src/db/repo/links.ts";
import { STREAM_FORMAT } from "../../src/tools/ytdlp.ts";

/**
 * A synthetic library, the same on every run (seeded PRNG): local files under `fileRoot` (they don't exist on disk)
 * and YouTube Music-only tracks with a link. Titles mix common words (Zipf-distributed: "love" lands in ~8 % of
 * tracks, as in a large real library) with a long tail of made-up words, so FTS ranking has realistic match counts.
 */

export const TRACKS = 100_000;
/** Every this many tracks one is YouTube Music-only (no local file). */
const STREAM_EVERY = 5;
const TRACKS_PER_ALBUM = 10;
const ALBUMS_PER_ARTIST = 4;
/** Fixed timestamp so the database bytes don't depend on when it was generated. */
const NOW = 1_766_000_000_000;
/** Share of title words taken from WORDS; the rest come from the made-up long tail. */
const COMMON_SHARE = 0.15;
const TAIL_WORDS = 20_000;
/** Share of artist-name words taken from NAME_WORDS. */
const COMMON_NAME_SHARE = 0.3;
const CONSONANTS = [
  "b",
  "d",
  "f",
  "g",
  "k",
  "l",
  "m",
  "n",
  "p",
  "r",
  "s",
  "t",
  "v",
  "z",
  "ch",
  "sh",
];
const VOWELS = ["a", "e", "i", "o", "u", "ai", "ou"];

const WORDS = [
  "love",
  "night",
  "heart",
  "time",
  "light",
  "fire",
  "dream",
  "rain",
  "home",
  "blue",
  "summer",
  "river",
  "gold",
  "shadow",
  "dance",
  "city",
  "ocean",
  "silver",
  "wild",
  "star",
  "road",
  "ghost",
  "glass",
  "storm",
  "winter",
  "echo",
  "paper",
  "machine",
  "garden",
  "electric",
  "midnight",
  "velvet",
  "thunder",
  "crystal",
  "neon",
  "desert",
  "morning",
  "stone",
  "honey",
  "mirror",
  "signal",
  "harbor",
  "orbit",
  "violet",
  "canyon",
  "lantern",
  "cathedral",
  "satellite",
  "überall",
  "corazón",
  "café",
  "naïve",
  "señorita",
  "jalapeño",
  "fiancée",
  "smörgås",
  "déjà",
  "mañana",
  "crème",
  "Ωmega",
  "zéro",
  "noël",
  "piñata",
  "año",
  "saudade",
  "fjord",
  "kaleidoscope",
  "labyrinth",
  "nocturne",
  "reverie",
];
const NAME_WORDS = [
  "The",
  "Black",
  "Silver",
  "Young",
  "Electric",
  "Velvet",
  "North",
  "Crystal",
  "Neon",
  "Lost",
  "Golden",
  "Broken",
  "Quiet",
  "Atlas",
  "Echo",
  "Wolves",
  "Kings",
  "Sisters",
  "Machines",
  "Parade",
  "Club",
  "Orchestra",
  "Collective",
  "Björk",
  "Sigur",
  "Røde",
  "Mötley",
  "Beyoncé",
  "Zoë",
  "Andrés",
  "Noémie",
  "Kraftwerk",
  "Daft",
  "Arcade",
  "Fleet",
];

/** mulberry32: small, fast and good enough for test data. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Draws from `words` with Zipf (s = 1) frequencies: the k-th word is k times rarer than the first. */
function zipf(words: readonly string[]): (rand: () => number) => string {
  const cdf: number[] = [];
  let sum = 0;
  for (let k = 1; k <= words.length; k++) cdf.push((sum += 1 / k));
  return (rand) => {
    const x = rand() * sum;
    let lo = 0;
    let hi = cdf.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    return words[lo]!;
  };
}

function tailWords(rand: () => number): string[] {
  const out = new Set<string>();
  while (out.size < TAIL_WORDS) {
    let w = "";
    const syllables = 2 + Math.floor(rand() * 2);
    for (let i = 0; i < syllables; i++)
      w +=
        CONSONANTS[Math.floor(rand() * CONSONANTS.length)]! +
        VOWELS[Math.floor(rand() * VOWELS.length)]!;
    out.add(w);
  }
  return [...out];
}

function phrase(
  rand: () => number,
  word: (rand: () => number) => string,
  min: number,
  max: number,
) {
  const count = min + Math.floor(rand() * (max - min + 1));
  const out = new Set<string>();
  for (let i = 0; i < count; i++) out.add(word(rand));
  const s = [...out].join(" ");
  return s[0]!.toUpperCase() + s.slice(1);
}

export interface SyntheticLibrary {
  /** Track ids of one album's local files, in order (track change, local). */
  localQueue: number[];
  /** Track ids of YouTube Music-only tracks with a cached stream URL (track change, cached URL). */
  streamQueue: number[];
  /** Queries a user would type: artist names, title words, prefixes, "artist title", a typo. */
  queries: string[];
}

/** Fill `file` (a fresh database) with TRACKS tracks. */
export function generate(file: string, fileRoot: string): SyntheticLibrary {
  const db = openDb(file, { log: nullLogger });
  try {
    return fill(db, fileRoot);
  } finally {
    db.close();
  }
}

function fill(db: Database, fileRoot: string): SyntheticLibrary {
  const rand = rng(0x5eed);
  const common = zipf(WORDS);
  const tail = tailWords(rand);
  const word = (r: () => number) =>
    r() < COMMON_SHARE ? common(r) : tail[Math.floor(r() * tail.length)]!;
  const commonName = zipf(NAME_WORDS);
  // Like titles: a few name words are everywhere ("The", "Black"), most are rare.
  const nameWord = (r: () => number) => {
    if (r() < COMMON_NAME_SHARE) return commonName(r);
    const w = tail[Math.floor(r() * tail.length)]!;
    return w[0]!.toUpperCase() + w.slice(1);
  };
  const artistCount = Math.ceil(TRACKS / TRACKS_PER_ALBUM / ALBUMS_PER_ARTIST);
  const seen = new Set<string>();
  const artists = Array.from({ length: artistCount }, (_, i) => {
    const name = phrase(rand, nameWord, 1, 3);
    // Repeats get a number so artists stay distinct (the normalized name is the identity).
    const unique = seen.has(name) ? `${name} ${i}` : name;
    seen.add(unique);
    return unique;
  });
  const lib: SyntheticLibrary = { localQueue: [], streamQueue: [], queries: [] };
  const expiresAt = NOW + 10 * 365 * 24 * 3600 * 1000;
  const titles: string[] = [];

  db.transaction(() => {
    for (let n = 0; n < TRACKS; n++) {
      const albumNo = Math.floor(n / TRACKS_PER_ALBUM);
      const artist = artists[Math.floor(albumNo / ALBUMS_PER_ARTIST)]!;
      const featured = rand() < 0.1 ? [artists[Math.floor(rand() * artists.length)]!] : [];
      const album = `${phrase(rng(albumNo), word, 1, 3)} ${albumNo}`;
      const title = phrase(rand, word, 1, 4);
      const durationMs = 120_000 + Math.floor(rand() * 240_000);
      titles.push(title);
      if (n % STREAM_EVERY === STREAM_EVERY - 1) {
        const videoId = `v${n.toString(36).padStart(10, "0")}`;
        const id = insertProviderTrack(
          db,
          {
            provider: "ytmusic",
            id: videoId,
            title,
            artists: [artist, ...featured].map((name) => ({ name })),
            album: {
              name: album,
              year: 1970 + (albumNo % 55),
              trackNo: (n % TRACKS_PER_ALBUM) + 1,
            },
            durationMs,
            kind: "song",
          },
          NOW,
        );
        upsertLink(
          db,
          {
            trackId: id,
            provider: "ytmusic",
            externalId: videoId,
            kind: "song",
            method: "exact",
            confidence: 1,
          },
          NOW,
        );
        if (lib.streamQueue.length < 50) {
          putCachedStream(db, "ytmusic", videoId, STREAM_FORMAT, {
            url: `https://rr1---sn-bench.googlevideo.com/videoplayback?id=${videoId}&expire=${expiresAt}`,
            headers: { "User-Agent": "Mozilla/5.0" },
            expiresAt,
            audio: { codec: "opus", bitrateKbps: 160 },
          });
          lib.streamQueue.push(id);
        }
        continue;
      }
      const id = upsertScannedFile(
        db,
        {
          path: `${fileRoot}/${artist}/${album}/${String((n % TRACKS_PER_ALBUM) + 1).padStart(2, "0")} ${title}.opus`,
          size: 3_000_000 + Math.floor(rand() * 6_000_000),
          mtimeMs: NOW,
          quickHash: n.toString(16).padStart(16, "0"),
          format: "opus",
          bitrate: 160_000,
          durationMs,
          title,
          artists: [artist, ...featured],
          album,
          albumArtist: artist,
          year: 1970 + (albumNo % 55),
          trackNo: (n % TRACKS_PER_ALBUM) + 1,
          discNo: 1,
          isrc: null,
          rgTrackGain: -6.5,
        },
        NOW,
      );
      // The first albums' local tracks make the local queue.
      if (lib.localQueue.length < 50) lib.localQueue.push(id);
    }
  })();

  // The worst cases: the most common words and short prefixes of them.
  lib.queries.push("love", "lo", "love night", "the", "black");
  const q = rng(0x9e7);
  const pick = <T>(list: readonly T[]) => list[Math.floor(q() * list.length)]!;
  for (let i = 0; i < 10; i++) {
    const artist = pick(artists);
    const title = pick(titles);
    const word = title.split(" ")[0]!;
    lib.queries.push(
      artist,
      word,
      word.slice(0, 3),
      `${artist.split(" ")[0]} ${title}`,
      title,
      // Typo: no track has every word, so search falls back to any word.
      `${word} qxzv`,
    );
  }
  return lib;
}
