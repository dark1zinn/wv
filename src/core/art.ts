import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Cover-art cache: one original per art URL, shared by downloads (embedding) and the daemon's art service, which adds
 * resized PNGs next to them. Every use touches a file's mtime, so `evictArt` can drop the least recently used ones.
 */

export interface ArtOptions {
  artDir: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Largest body accepted; anything bigger is not cover art. Default 10 MB. */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Size suffix of Google image CDN URLs (YouTube Music art): `=w120-h120-l90-rj`. */
const GOOGLE_SIZE = /=w\d+-h\d+(-[^/?#]*)?$/;

/**
 * The same art at about `px` pixels. YouTube Music hands out 60–226 px thumbnails, but its CDN scales any size on
 * request; other URLs (Spotify's 640 px art) come back unchanged.
 */
export function largeArtUrl(url: string, px = 1200): string {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return url;
  }
  if (!host.endsWith(".googleusercontent.com") && !host.endsWith(".ggpht.com")) return url;
  return url.replace(GOOGLE_SIZE, (_, rest: string | undefined) => `=w${px}-h${px}${rest ?? ""}`);
}

/** Same URL fetched concurrently (two downloads from one album) shares one request. */
const inflight = new Map<string, Promise<string>>();

/**
 * Path of the cached image for `url` (`<artDir>/<sha1(url)>.jpg|png`), downloading it first if needed. The extension
 * comes from the magic bytes, not `Content-Type`, which CDNs get wrong; anything that is neither JPEG nor PNG throws.
 */
export function cachedArt(url: string, o: ArtOptions): Promise<string> {
  const base = join(o.artDir, createHash("sha1").update(url).digest("hex"));
  let p = inflight.get(base);
  if (!p) {
    p = lookupOrDownload(url, base, o).finally(() => inflight.delete(base));
    inflight.set(base, p);
  }
  return p;
}

async function lookupOrDownload(url: string, base: string, o: ArtOptions): Promise<string> {
  for (const ext of ["jpg", "png"]) {
    const path = `${base}.${ext}`;
    if (await touchArt(path)) return path;
  }
  const body = await download(url, o);
  const ext = startsWith(body, JPEG) ? "jpg" : startsWith(body, PNG) ? "png" : null;
  if (!ext) throw new Error(`cover art at ${url} is not a JPEG or PNG image`);
  await mkdir(o.artDir, { recursive: true });
  const path = `${base}.${ext}`;
  // tmp + rename so a concurrent reader (or a crash mid-write) never leaves a truncated image under the final name.
  const tmp = `${base}.${process.pid}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(tmp, body);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return path;
}

async function download(url: string, o: ArtOptions): Promise<Uint8Array> {
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await (o.fetch ?? fetch)(url, {
    signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
    redirect: "follow",
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`can't fetch cover art from ${url}: HTTP ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length"));
  if (declared > maxBytes) {
    await res.body.cancel();
    throw new Error(`cover art at ${url} is too large (${declared} bytes)`);
  }
  // Count while streaming: Content-Length can be missing or wrong. Throwing out of the loop cancels the stream.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`cover art at ${url} is larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function startsWith(body: Uint8Array, magic: number[]): boolean {
  return magic.every((b, i) => body[i] === b);
}

/** Mark a cache file as used now (eviction goes by mtime: atime is often off). False when it doesn't exist. */
export function touchArt(path: string, now = new Date()): Promise<boolean> {
  return utimes(path, now, now).then(
    () => true,
    () => false,
  );
}

/** Size the art cache is trimmed to. */
export const ART_CACHE_MAX_BYTES = 500 * 1024 * 1024;
/** Files used this recently are never evicted: a client may be about to read the path it was just handed. */
const EVICT_GRACE_MS = 60_000;
/** A temp file this old is a crash leftover, not a write in flight. */
const STALE_TMP_MS = 60 * 60_000;

export interface EvictResult {
  removed: number;
  /** Bytes left in the cache. */
  bytes: number;
}

/** Delete the least recently used files of `artDir` until it holds at most `maxBytes`. A missing dir is empty. */
export async function evictArt(
  artDir: string,
  o: { maxBytes?: number; now?: number } = {},
): Promise<EvictResult> {
  const maxBytes = o.maxBytes ?? ART_CACHE_MAX_BYTES;
  const now = o.now ?? Date.now();
  const names = await readdir(artDir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const files: { path: string; size: number; used: number }[] = [];
  let bytes = 0;
  let removed = 0;
  for (const name of names) {
    const path = join(artDir, name);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    if (name.endsWith(".tmp") && now - st.mtimeMs > STALE_TMP_MS) {
      await rm(path, { force: true });
      removed++;
      continue;
    }
    bytes += st.size;
    // Temp files in flight count towards the size but are never candidates.
    if (!name.endsWith(".tmp")) files.push({ path, size: st.size, used: st.mtimeMs });
  }
  if (bytes <= maxBytes) return { removed, bytes };
  files.sort((a, b) => a.used - b.used);
  for (const f of files) {
    if (bytes <= maxBytes || now - f.used < EVICT_GRACE_MS) break;
    await rm(f.path, { force: true });
    bytes -= f.size;
    removed++;
  }
  return { removed, bytes };
}
