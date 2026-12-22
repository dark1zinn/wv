import type { Config } from "../../core/config/schema.ts";
import type { Logger } from "../../core/log.ts";
import type { Paths } from "../../core/paths.ts";
import { createSpotifyApiProvider } from "../../providers/spotify-api/provider.ts";
import { startPkceLogin } from "../../providers/spotify-api/pkce.ts";
import type { SpotifyManifest } from "../../providers/spotify-web/manifest.ts";
import {
  DEFAULT_MANIFEST_URL,
  type ManifestStore,
  updateManifest,
} from "../../providers/spotify-web/manifest-store.ts";
import { createSpotifyWebProvider } from "../../providers/spotify-web/provider.ts";
import { browserLogin } from "../../tools/browser-login.ts";
import { defaultBrowserId, importBrowsers } from "../../tools/browsers.ts";
import { importBrowserCookies } from "../../tools/cookie-import.ts";
import type { AuthDeps } from "./manager.ts";

/** A remote manifest check after a token failure happens at most this often (PLAN §6.3: refetch once, then retry). */
const REMOTE_MANIFEST_EVERY_MS = 60 * 60_000;

export interface RealAuthDepsOptions {
  config: Config;
  paths: Paths;
  log: Logger;
  manifests: ManifestStore;
  /** yt-dlp for browser-profile cookie import. */
  ytdlpPath: () => Promise<string>;
}

/** The production `AuthDeps`: real provider clients, the browser/CDP login, yt-dlp cookie import. */
export function realAuthDeps(o: RealAuthDepsOptions): AuthDeps {
  const { config, paths, log, manifests } = o;
  let remoteCheckedAt = 0;

  /** Newer manifest after the token endpoint rejected us: the cache first, then (rarely) the release asset. */
  const reloadManifest = async (): Promise<SpotifyManifest | null> => {
    const cached = await manifests.reload();
    if (cached) return cached;
    const now = Date.now();
    if (now - remoteCheckedAt < REMOTE_MANIFEST_EVERY_MS) return null;
    remoteCheckedAt = now;
    try {
      const r = await updateManifest({
        url: config.providers.spotify_web.manifest_url || DEFAULT_MANIFEST_URL,
        allowUnsigned: config.providers.spotify_web.allow_unsigned_manifest,
        cacheDir: paths.manifestsDir,
        log: log.child({ mod: "manifest" }),
      });
      return r.updated ? ((await manifests.reload()) ?? r.manifest) : null;
    } catch (e) {
      log.warn("spotify-web manifest update failed", { error: e });
      return null;
    }
  };

  return {
    spotifyWeb: (cookies) =>
      createSpotifyWebProvider({
        cookies,
        manifest: () => manifests.current(),
        reloadManifest,
        log: log.child({ mod: "spotify-web" }),
      }),
    spotifyApi: (tokens, onTokens) =>
      createSpotifyApiProvider({ tokens, onTokens, log: log.child({ mod: "spotify-api" }) }),
    startPkce: ({ clientId, port }) => startPkceLogin({ clientId, port }),
    browserLogin: async ({ target, browser, env, signal }) =>
      browserLogin({
        target,
        ...(browser ? { browser } : { prefer: await defaultBrowserId({ env, home: paths.home }) }),
        env,
        signal,
        log: log.child({ mod: "login" }),
      }),
    importCookies: async ({ target, browser, profile, env }) =>
      importBrowserCookies({
        target,
        browser,
        ...(profile ? { profile } : {}),
        ytdlp: await o.ytdlpPath(),
        runtimeDir: paths.runtimeDir,
        env,
        log: log.child({ mod: "login" }),
      }),
    importBrowsers: (env) => importBrowsers({ env, home: paths.home }),
  };
}
