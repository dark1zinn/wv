import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cachedArt, evictArt, largeArtUrl, touchArt } from "../core/art.ts";
import { rgbToHsl } from "../core/color.ts";
import type { Logger } from "../core/log.ts";
import { decodePng, type RgbaImage } from "../core/png.ts";
import { albumArtUrl, getTracks, type TrackView } from "../db/repo/library.ts";
import { linksForTrack } from "../db/repo/links.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { ArtView, CoverPaletteView } from "../ipc/protocol.ts";

/**
 * art.get: a track's cover resized for the TUI, as a PNG in the art cache. Sources, best first: the album's provider
 * art, the cover embedded in the local file, a cover/folder/front image next to it, the thumbnail of the linked
 * YouTube video (uploads that belong to no album have nothing else). `Bun.Image` decodes and resizes on its own
 * worker thread, so this only bounds how many such jobs run at once.
 */

export interface ArtServiceOptions {
  db: Database;
  log: Logger;
  artDir: string;
  /** ffmpeg's path, null when it isn't installed (embedded covers are then skipped). */
  ffmpeg: () => Promise<string | null>;
  fetch?: typeof fetch;
  now?: () => number;
}

type Rendered = Omit<ArtView, "trackId" | "path">;
type Input = string | Uint8Array;

/** Image jobs at once: each holds a full-size decode in memory. */
const MAX_JOBS = 2;
/** Larger "covers" are refused before their pixels are allocated (100 MB as RGBA). */
const MAX_PIXELS = 25_000_000;
/** An embedded cover is never larger than this; more is not a cover. */
const MAX_EMBEDDED_BYTES = 20 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 15_000;
/** A source that failed (network, decode) is skipped this long. */
const FAILURE_TTL_MS = 5 * 60_000;
/** A file version without an embedded cover; its key changes when the file does. */
const ABSENT_TTL_MS = 60 * 60_000;
/** A missing ffmpeg is looked for again after this long. */
const FFMPEG_RECHECK_MS = 10 * 60_000;
const SWEEP_DELAY_MS = 2 * 60_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
/** Sides of the thumbnails the dominant colour and the palette are read from. */
const COLOR_SAMPLE = 16;
const PALETTE_SAMPLE = 24;
/**
 * tEXt keyword of the colours (`#rrggbb hue sat accentHue accentSat`), stored right after IHDR so a cache hit reads
 * them from the first bytes. Files from before 0.1.3 hold only the first one.
 */
const COLOR_KEYWORD = "wv-color";
const HEADER_BYTES = 128;
/** 320×180, the largest thumbnail every video has without black bars. */
export const videoThumbnail = (id: string) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
const FOLDER_IMAGE = /^(cover|folder|front)\.(jpe?g|png)$/i;
const FOLDER_ORDER = ["cover", "folder", "front"];

export class ArtService {
  readonly #o: ArtServiceOptions;
  readonly #now: () => number;
  /** Identical art.get calls share one lookup. */
  readonly #requests = new Map<string, Promise<ArtView | null>>();
  /** Two tracks of one album at one size share one render, by output path. */
  readonly #jobs = new Map<string, Promise<Rendered | null>>();
  /** Source key → time until which it isn't tried again. */
  readonly #skip = new Map<string, number>();
  #running = 0;
  readonly #queue: (() => void)[] = [];
  #ffmpeg: { path: string | null; at: number } | null = null;
  #lastSweep: number;
  #sweeping = false;

  constructor(opts: ArtServiceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#lastSweep = this.#now();
  }

  /** Schedule the start-up eviction sweep; it doesn't hold the process open. */
  start(): void {
    setTimeout(() => void this.#sweep(), SWEEP_DELAY_MS).unref();
  }

  /** The art of a track at most `width`×`height` px, null when it has none. Unknown tracks are NOT_FOUND. */
  get(p: { trackId: number; width: number; height: number }): Promise<ArtView | null> {
    const t = getTracks(this.#o.db, [p.trackId])[0];
    if (!t) return Promise.reject(new RpcError(RpcCode.NOT_FOUND, `no track with id ${p.trackId}`));
    const key = `${t.id}:${p.width}x${p.height}`;
    let r = this.#requests.get(key);
    if (!r) {
      r = this.#lookup(t, p.width, p.height).finally(() => this.#requests.delete(key));
      this.#requests.set(key, r);
    }
    return r;
  }

  async #lookup(t: TrackView, w: number, h: number): Promise<ArtView | null> {
    const url = t.albumId === null ? null : albumArtUrl(this.#o.db, t.albumId);
    const cover =
      (url && (await this.#remote(t.id, largeArtUrl(url), w, h))) ||
      (t.path && (await this.#beside(t.id, t.path, w, h)));
    if (cover) return cover;
    const video = linksForTrack(this.#o.db, t.id, "ytmusic")[0];
    return video ? this.#remote(t.id, videoThumbnail(video.externalId), w, h) : null;
  }

  #remote(trackId: number, url: string, w: number, h: number): Promise<ArtView | null> {
    return this.#from(trackId, `url:${url}`, w, h, () =>
      cachedArt(url, {
        artDir: this.#o.artDir,
        ...(this.#o.fetch ? { fetch: this.#o.fetch } : {}),
      }),
    );
  }

  /** The cover inside the audio file, else an image in its folder. */
  async #beside(trackId: number, file: string, w: number, h: number): Promise<ArtView | null> {
    const st = await stat(file).catch(() => null);
    if (st) {
      // mtime and size in the key: a retagged file gets its new cover.
      const v = await this.#from(trackId, `file:${file}:${st.mtimeMs}:${st.size}`, w, h, () =>
        this.#embedded(file),
      );
      if (v) return v;
    }
    const folder = await folderImage(dirname(file));
    if (!folder) return null;
    return this.#from(trackId, `file:${folder.path}:${folder.mtimeMs}:${folder.size}`, w, h, () =>
      Promise.resolve(folder.path),
    );
  }

  /** The cached render of source `key`, else rendered from `load()` (null: the source has no image). */
  async #from(
    trackId: number,
    key: string,
    w: number,
    h: number,
    load: () => Promise<Input | null>,
  ): Promise<ArtView | null> {
    const hash = createHash("sha1").update(key).digest("hex");
    const path = join(this.#o.artDir, `${hash}-${w}x${h}.png`);
    const cached = await readCached(path);
    if (cached) return { trackId, path, ...cached };
    const until = this.#skip.get(key);
    if (until !== undefined) {
      if (until > this.#now()) return null;
      this.#skip.delete(key);
    }
    let job = this.#jobs.get(path);
    if (!job) {
      job = this.#render(key, path, w, h, load).finally(() => this.#jobs.delete(path));
      this.#jobs.set(path, job);
    }
    const r = await job;
    return r && { trackId, path, ...r };
  }

  async #render(
    key: string,
    path: string,
    w: number,
    h: number,
    load: () => Promise<Input | null>,
  ): Promise<Rendered | null> {
    const { log } = this.#o;
    let input: Input | null;
    try {
      input = await load();
    } catch (e) {
      log.warn("can't load cover art", { source: key, error: e });
      this.#skip.set(key, this.#now() + FAILURE_TTL_MS);
      return null;
    }
    if (input === null) {
      this.#skip.set(key, this.#now() + ABSENT_TTL_MS);
      return null;
    }
    const src = input;
    try {
      const r = await this.#limit(() => this.#write(src, path, w, h));
      this.#maybeSweep();
      return r;
    } catch (e) {
      log.warn("can't decode cover art", { source: key, error: e });
      this.#skip.set(key, this.#now() + FAILURE_TTL_MS);
      return null;
    }
  }

  async #write(input: Input, path: string, w: number, h: number): Promise<Rendered> {
    const png = await new Bun.Image(input, { maxPixels: MAX_PIXELS })
      .resize(w, h, { fit: "inside", withoutEnlargement: true })
      .png()
      .bytes();
    // The colours come from the small output, not the source: a second full-size decode would cost far more.
    const color = dominantColor(await sample(png, COLOR_SAMPLE));
    const palette = coverPalette(await sample(png, PALETTE_SAMPLE));
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    await mkdir(this.#o.artDir, { recursive: true });
    await save(path, withColors(png, color, palette));
    return { width: view.getUint32(16), height: view.getUint32(20), color, palette };
  }

  /** At most MAX_JOBS at once; a finishing job hands its slot straight to the next in line. */
  async #limit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#running >= MAX_JOBS) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#queue.push(resolve);
      await promise;
    } else this.#running++;
    try {
      return await fn();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#running--;
    }
  }

  /** The cover embedded in `file` (an attached picture), null without one or without ffmpeg. */
  async #embedded(file: string): Promise<Uint8Array | null> {
    const ffmpeg = await this.#ffmpegPath();
    if (!ffmpeg) return null;
    const proc = Bun.spawn(
      [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        file,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-c:v",
        "copy",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: FFMPEG_TIMEOUT_MS,
      },
    );
    const [bytes, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
    // A file without a picture stream exits non-zero; so does one ffmpeg can't read, which has no usable cover either.
    if (code !== 0 || bytes.length === 0) return null;
    if (bytes.length > MAX_EMBEDDED_BYTES)
      throw new Error(`embedded cover is ${bytes.length} bytes`);
    return bytes;
  }

  async #ffmpegPath(): Promise<string | null> {
    const known = this.#ffmpeg;
    if (known && (known.path || this.#now() - known.at < FFMPEG_RECHECK_MS)) return known.path;
    const path = await this.#o.ffmpeg();
    this.#ffmpeg = { path, at: this.#now() };
    return path;
  }

  #maybeSweep(): void {
    if (this.#now() - this.#lastSweep >= SWEEP_INTERVAL_MS) void this.#sweep();
  }

  async #sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    this.#lastSweep = this.#now();
    try {
      const r = await evictArt(this.#o.artDir, { now: this.#now() });
      if (r.removed > 0)
        this.#o.log.info("evicted cover art", {
          files: r.removed,
          bytes: r.bytes,
        });
    } catch (e) {
      this.#o.log.warn("art cache eviction failed", { error: e });
    } finally {
      this.#sweeping = false;
    }
  }
}

/** `png` squeezed to `side`×`side` pixels. */
async function sample(png: Uint8Array, side: number): Promise<RgbaImage> {
  return decodePng(await new Bun.Image(png).resize(side, side, { fit: "fill" }).png().bytes());
}

/** tmp + rename: a client never reads a half-written PNG, and a crash leaves only a `.tmp` for eviction. */
async function save(path: string, png: Uint8Array): Promise<void> {
  const tmp = `${path}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(tmp, png);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** cover.jpg before folder.png before front.jpeg, any case. */
async function folderImage(
  dir: string,
): Promise<{ path: string; mtimeMs: number; size: number } | null> {
  const names = await readdir(dir).catch(() => []);
  const rank = (n: string) => FOLDER_ORDER.indexOf(n.slice(0, n.indexOf(".")).toLowerCase());
  const found = names.filter((n) => FOLDER_IMAGE.test(n)).sort((a, b) => rank(a) - rank(b));
  for (const name of found) {
    const path = join(dir, name);
    const st = await stat(path).catch(() => null);
    if (st?.isFile()) return { path, mtimeMs: st.mtimeMs, size: st.size };
  }
  return null;
}

/** Size and colours of a render in the cache, touched as used; null when missing or not one of ours. */
async function readCached(path: string): Promise<Rendered | null> {
  if (!(await touchArt(path))) return null;
  const head = await Bun.file(path)
    .slice(0, HEADER_BYTES)
    .bytes()
    .catch(() => null);
  if (!head || head.length < 64) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const len = view.getUint32(33);
  const text = new TextDecoder().decode(head.subarray(41, 41 + len));
  const kind = String.fromCharCode(...head.subarray(37, 41));
  if (kind !== "tEXt" || !text.startsWith(`${COLOR_KEYWORD}\0`)) return null;
  const m = /^(#[0-9a-f]{6})(?: ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+))?$/.exec(
    text.slice(COLOR_KEYWORD.length + 1),
  );
  if (!m) return null;
  const color = m[1] as `#${string}`;
  const size = { width: view.getUint32(16), height: view.getUint32(20) };
  if (m[2]) {
    const [hue, sat, accentHue, accentSat] = m.slice(2).map(Number) as [
      number,
      number,
      number,
      number,
    ];
    return { ...size, color, palette: { hue, sat, accentHue, accentSat } };
  }
  // Rendered before palettes existed: add one, so the cover isn't fetched and scaled again for it.
  try {
    const png = await Bun.file(path).bytes();
    const palette = coverPalette(await sample(png, PALETTE_SAMPLE));
    await save(path, withColors(png, color, palette));
    return { ...size, color, palette };
  } catch {
    return null;
  }
}

/** `png` with a tEXt chunk holding its colours inserted after IHDR (which always ends at byte 33). */
function withColors(png: Uint8Array, color: string, p: CoverPaletteView): Uint8Array {
  const text = `${color} ${p.hue} ${p.sat} ${p.accentHue} ${p.accentSat}`;
  const data = new TextEncoder().encode(`tEXt${COLOR_KEYWORD}\0${text}`);
  const chunk = new Uint8Array(data.length + 8);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length - 4);
  chunk.set(data, 4);
  view.setUint32(4 + data.length, Bun.hash.crc32(data));
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

/** Hue buckets the representative colour is chosen from. */
const HUES = 12;
/** Below this saturation (or value) a pixel counts as grey: it votes for no hue. */
const MIN_SATURATION = 0.2;
const MIN_VALUE = 0.15;
/** A hue must cover this share of the image to beat the plain average. */
const MIN_HUE_SHARE = 0.05;
/** Contrast of white text on the colour (WCAG AA for normal text). */
const MIN_CONTRAST = 4.5;
const FALLBACK = "#3a3a3a";

/**
 * A representative colour of `img` for a background behind white text: the average of its strongest hue (weighted by
 * saturation, so a vivid accent beats a muddy mix of everything), else of all pixels for grey images, then darkened
 * until white on it reaches a 4.5:1 contrast.
 */
export function dominantColor(img: RgbaImage): `#${string}` {
  const sums = Array.from({ length: HUES }, () => ({
    r: 0,
    g: 0,
    b: 0,
    w: 0,
    n: 0,
  }));
  let r = 0;
  let g = 0;
  let b = 0;
  let opaque = 0;
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3]! < 128) continue;
    const pr = d[i]!;
    const pg = d[i + 1]!;
    const pb = d[i + 2]!;
    r += pr;
    g += pg;
    b += pb;
    opaque++;
    const max = Math.max(pr, pg, pb);
    const min = Math.min(pr, pg, pb);
    const s = max === 0 ? 0 : (max - min) / max;
    if (s < MIN_SATURATION || max / 255 < MIN_VALUE) continue;
    const c = max - min;
    const hue =
      max === pr ? ((pg - pb) / c + 6) % 6 : max === pg ? (pb - pr) / c + 2 : (pr - pg) / c + 4;
    const bucket = sums[Math.floor((hue / 6) * HUES) % HUES]!;
    bucket.r += pr * s;
    bucket.g += pg * s;
    bucket.b += pb * s;
    bucket.w += s;
    bucket.n++;
  }
  if (opaque === 0) return FALLBACK;
  const best = sums.reduce((a, x) => (x.w > a.w ? x : a));
  let rgb =
    best.n >= opaque * MIN_HUE_SHARE
      ? [best.r / best.w, best.g / best.w, best.b / best.w]
      : [r / opaque, g / opaque, b / opaque];
  rgb = rgb.map(Math.round);
  while (1.05 / (luminance(rgb) + 0.05) < MIN_CONTRAST) rgb = rgb.map((x) => Math.floor(x * 0.9));
  return `#${rgb.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** Limits of the palette's saturations: a background that stays calm, an accent that stays a colour. */
const MAX_SAT = 0.6;
const ACCENT_SAT = [0.45, 0.8] as const;

const round = (n: number, digits: number) => Number(n.toFixed(digits));

/** The average colour of `img` for a background, and its most vivid spot (saturated, neither dark nor pale). */
export function coverPalette(img: RgbaImage): CoverPaletteView {
  const d = img.data;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  let best = [0, 0, 0];
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3]! < 128) continue;
    r += d[i]!;
    g += d[i + 1]!;
    b += d[i + 2]!;
    n++;
    const hsl = rgbToHsl(d[i]!, d[i + 1]!, d[i + 2]!);
    const score = hsl[1] * (1 - Math.abs(hsl[2] - 0.55) * 1.6);
    if (score > bestScore) {
      bestScore = score;
      best = hsl;
    }
  }
  const [hue, sat] = n ? rgbToHsl(r / n, g / n, b / n) : [0, 0];
  return {
    hue: round(hue, 1),
    sat: round(Math.min(MAX_SAT, sat), 3),
    accentHue: round(best[0]!, 1),
    accentSat: round(Math.max(ACCENT_SAT[0], Math.min(ACCENT_SAT[1], best[1]!)), 3),
  };
}

/** WCAG relative luminance of an sRGB colour. */
function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((x) => {
    const c = x / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
