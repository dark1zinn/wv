import * as v from "valibot";

/**
 * The spotify-web manifest (PLAN §6.3): the volatile values Spotify changes with every web player release, kept out
 * of code so they can be updated without a wv release. `scripts/spotify-manifest.ts` regenerates the bundled copy
 * from the live web player.
 */

const base32 = v.pipe(v.string(), v.regex(/^[A-Z2-7]+=*$/, "expected base32"));
const sha256 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest"));

export const SpotifyManifestSchema = v.object({
  schema: v.literal(1),
  /** YYYY-MM-DD the values were taken from the web player. */
  updated: v.pipe(v.string(), v.isoDate()),
  /** Web player version sent as `spotify-app-version` and in the client-token request. */
  clientVersion: v.pipe(v.string(), v.minLength(1)),
  /** TOTP secrets, newest version first: `v` goes out as `totpVer`, `s` is the base32 HMAC key. */
  totp: v.pipe(
    v.array(v.object({ v: v.pipe(v.number(), v.integer()), s: base32 })),
    v.minLength(1),
  ),
  /** GraphQL persisted-query hashes by operation name. */
  ops: v.record(v.string(), sha256),
});

export type SpotifyManifest = v.InferOutput<typeof SpotifyManifestSchema>;

/** Operations wv uses; a manifest missing one of these can't serve the provider. */
export const REQUIRED_OPS = [
  "profileAttributes",
  "libraryV3",
  "fetchPlaylist",
  "fetchLibraryTracks",
  "getTrack",
] as const;

export type SpotifyOp = (typeof REQUIRED_OPS)[number];

export function parseManifest(json: unknown): SpotifyManifest {
  const m = v.parse(SpotifyManifestSchema, json);
  const missing = REQUIRED_OPS.filter((op) => !m.ops[op]);
  if (missing.length > 0)
    throw new Error(`spotify-web manifest lacks operations: ${missing.join(", ")}`);
  return m;
}
