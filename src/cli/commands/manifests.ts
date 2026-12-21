import { defineCommand } from "citty";
import type { Logger } from "../../core/log.ts";
import {
  DEFAULT_MANIFEST_URL,
  type ManifestUpdate,
  ManifestUpdateError,
  updateManifest,
} from "../../providers/spotify-web/manifest-store.ts";
import type { CliContext } from "../context.ts";
import { CliError, Exit } from "../exit.ts";

/**
 * `wv update-manifests` (PLAN §6.3): fetch the signed spotify-web manifest from wv's release assets (or
 * `providers.spotify_web.manifest_url`) into the manifest cache. Runs in the CLI; the daemon picks the cache up on its
 * next token failure.
 */
export default (ctx: CliContext) =>
  defineCommand({
    meta: { name: "update-manifests", description: "Update the spotify-web manifest" },
    async run() {
      const cfg = (await ctx.config()).providers.spotify_web;
      // Warnings (unsigned manifest, ignored cache) matter to whoever runs this; the rest is daemon-log detail.
      const log: Logger = {
        debug() {},
        info() {},
        warn: (msg) => ctx.out.error(`warning: ${msg}`),
        error: (msg) => ctx.out.error(msg),
        child: () => log,
      };
      let r: ManifestUpdate;
      try {
        r = await updateManifest({
          url: cfg.manifest_url || DEFAULT_MANIFEST_URL,
          allowUnsigned: cfg.allow_unsigned_manifest,
          cacheDir: ctx.paths.manifestsDir,
          log,
        });
      } catch (e) {
        if (e instanceof ManifestUpdateError) {
          throw new CliError(e.message, Exit.provider, { kind: e.kind });
        }
        throw e;
      }

      if (ctx.out.json) {
        ctx.out.data({
          updated: r.updated,
          source: r.source,
          manifest: { updated: r.manifest.updated, clientVersion: r.manifest.clientVersion },
        });
        return;
      }
      ctx.out.print(
        r.updated
          ? `spotify-web manifest updated to ${r.manifest.updated} (from ${r.source})`
          : `spotify-web manifest is up to date (${r.manifest.updated})`,
      );
    },
  });
