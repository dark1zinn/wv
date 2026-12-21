import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Cover-art cache: one file per art URL, shared by downloads (embedding) and the TUI. Eviction is M7. */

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
    if (
      await stat(path).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return path;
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
