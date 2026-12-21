import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyMinisign } from "../../core/minisign.ts";
import type { Logger } from "../../core/log.ts";
import { errorText, type FetchLike } from "../../core/net/http.ts";
import bundledJson from "./manifest.json";
import { parseManifest, type SpotifyManifest } from "./manifest.ts";

/**
 * Where the spotify-web provider gets its manifest (PLAN §6.3, §22): the bundled copy, or a newer one that
 * `wv update-manifests` downloaded from wv's release assets, verified with minisign and cached in `paths.manifestsDir`.
 */

/** Base64 key line of `packaging/minisign.pub`: the key wv releases sign manifests with. */
export const RELEASE_PUBLIC_KEY = "RWQNXwX3FLas3wGX1N977Qs0d0i1hvSBaozfgffK4sheSQKyDR1PIheI";

/** Release asset `wv update-manifests` downloads unless `providers.spotify_web.manifest_url` overrides it. */
export const DEFAULT_MANIFEST_URL =
  "https://github.com/dark1zinn/wv/releases/latest/download/spotify-web-manifest.json";

const CACHE_FILE = "spotify-web.json";
const FETCH_TIMEOUT_MS = 30_000;

/** The manifest wv ships with. */
export const bundledManifest = (): SpotifyManifest => parseManifest(bundledJson);

/** True when `a` is newer than `b`: later `updated`, ties broken by the newest TOTP version. */
export function isNewer(a: SpotifyManifest, b: SpotifyManifest): boolean {
  if (a.updated !== b.updated) return a.updated > b.updated;
  return (a.totp[0]?.v ?? -1) > (b.totp[0]?.v ?? -1);
}

/** The cached manifest, or null when there is none or it doesn't parse (logged). */
function readCached(cacheDir: string, log: Logger): SpotifyManifest | null {
  const path = join(cacheDir, CACHE_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("can't read the cached spotify-web manifest", { path, error: errorText(e) });
    }
    return null;
  }
  try {
    return parseManifest(JSON.parse(text));
  } catch (e) {
    log.warn("ignoring an invalid cached spotify-web manifest", { path, error: errorText(e) });
    return null;
  }
}

/** The newer of `bundled` and the cache; an older cache is ignored with a warning. */
function pickCurrent(cacheDir: string, log: Logger, bundled: SpotifyManifest): SpotifyManifest {
  const cached = readCached(cacheDir, log);
  if (!cached) return bundled;
  if (isNewer(cached, bundled)) return cached;
  if (cached.updated !== bundled.updated || cached.totp[0]?.v !== bundled.totp[0]?.v) {
    log.warn("ignoring a cached spotify-web manifest older than the bundled one", {
      cached: cached.updated,
      bundled: bundled.updated,
    });
  }
  return bundled;
}

export interface ManifestStore {
  /** The manifest the provider should use now. */
  current(): SpotifyManifest;
  /** Re-read the cache (e.g. after a token failure); the manifest when it's newer than `current()` was, else null. */
  reload(): Promise<SpotifyManifest | null>;
}

export function openManifestStore(opts: {
  /** `paths.manifestsDir`. */
  cacheDir: string;
  log: Logger;
  bundled?: SpotifyManifest;
}): ManifestStore {
  const bundled = opts.bundled ?? bundledManifest();
  let current = pickCurrent(opts.cacheDir, opts.log, bundled);
  return {
    current: () => current,
    async reload() {
      const cached = readCached(opts.cacheDir, opts.log);
      if (!cached || !isNewer(cached, current)) return null;
      current = cached;
      opts.log.info("loaded a newer spotify-web manifest", { updated: current.updated });
      return current;
    },
  };
}

/**
 * Why `updateManifest` failed: `missing` (nothing published at the URL, HTTP 404), `network` (unreachable or an HTTP
 * error), `signature` (missing or bad minisign signature), `invalid` (not a usable manifest).
 */
export class ManifestUpdateError extends Error {
  override readonly name = "ManifestUpdateError";
  constructor(
    readonly kind: "missing" | "network" | "signature" | "invalid",
    message: string,
    opts: { cause?: unknown } = {},
  ) {
    super(message, opts);
  }
}

/** Outcome of `updateManifest`: `manifest` is the one in effect afterwards, `source` the URL it was checked against. */
export interface ManifestUpdate {
  updated: boolean;
  manifest: SpotifyManifest;
  source: string;
}

async function download(fetchFn: FetchLike, url: string, what: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "follow" });
  } catch (e) {
    throw new ManifestUpdateError(
      "network",
      `can't download ${what} from ${url}: ${errorText(e)}`,
      {
        cause: e,
      },
    );
  }
  if (res.status === 404) {
    throw new ManifestUpdateError(
      "missing",
      `no published ${what} at ${url} (HTTP 404); the bundled manifest stays in use`,
    );
  }
  if (!res.ok) {
    throw new ManifestUpdateError(
      "network",
      `can't download ${what} from ${url}: HTTP ${res.status}`,
    );
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** tmp + rename so a reader never sees a partial file; 0600 like every other file under the data dir. */
function writeCache(cacheDir: string, body: Uint8Array): void {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const path = join(cacheDir, CACHE_FILE);
  const tmp = join(cacheDir, `.${CACHE_FILE}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Download the manifest at `url` and its `<url>.minisig`, verify the signature (skipped only with `allowUnsigned`,
 * i.e. `allow_unsigned_manifest = true`), and cache it when it's newer than the current one. Returns the manifest in
 * effect afterwards; throws `ManifestUpdateError`.
 */
export async function updateManifest(opts: {
  url: string;
  allowUnsigned: boolean;
  cacheDir: string;
  log: Logger;
  fetch?: FetchLike;
  /** Test seam; defaults to `RELEASE_PUBLIC_KEY`. */
  publicKey?: string;
  bundled?: SpotifyManifest;
}): Promise<ManifestUpdate> {
  const fetchFn = opts.fetch ?? fetch;
  const body = await download(fetchFn, opts.url, "spotify-web manifest");

  if (opts.allowUnsigned) {
    opts.log.warn("accepting an unsigned spotify-web manifest (allow_unsigned_manifest)", {
      url: opts.url,
    });
  } else {
    const sigUrl = `${opts.url}.minisig`;
    let sig: Uint8Array;
    try {
      sig = await download(fetchFn, sigUrl, "manifest signature");
    } catch (e) {
      if (e instanceof ManifestUpdateError && e.kind === "missing") {
        throw new ManifestUpdateError(
          "signature",
          `${opts.url} has no signature at ${sigUrl}; refusing an unsigned manifest (set providers.spotify_web.allow_unsigned_manifest = true to accept it)`,
        );
      }
      throw e;
    }
    try {
      verifyMinisign(opts.publicKey ?? RELEASE_PUBLIC_KEY, body, new TextDecoder().decode(sig));
    } catch (e) {
      throw new ManifestUpdateError(
        "signature",
        `bad signature on the spotify-web manifest from ${opts.url}: ${errorText(e)}`,
        { cause: e },
      );
    }
  }

  let manifest: SpotifyManifest;
  try {
    manifest = parseManifest(JSON.parse(new TextDecoder().decode(body)));
  } catch (e) {
    throw new ManifestUpdateError(
      "invalid",
      `the spotify-web manifest from ${opts.url} is invalid: ${errorText(e)}`,
      { cause: e },
    );
  }

  const current = pickCurrent(opts.cacheDir, opts.log, opts.bundled ?? bundledManifest());
  if (!isNewer(manifest, current)) return { updated: false, manifest: current, source: opts.url };
  writeCache(opts.cacheDir, body);
  opts.log.info("cached a newer spotify-web manifest", {
    updated: manifest.updated,
    url: opts.url,
  });
  return { updated: true, manifest, source: opts.url };
}
