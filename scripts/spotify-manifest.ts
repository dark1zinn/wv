#!/usr/bin/env bun
/**
 * Regenerates the bundled spotify-web manifest from the live web player: `bun scripts/spotify-manifest.ts`.
 * Reads open.spotify.com's HTML (client version), the main web-player bundle (TOTP secret table, GraphQL op hashes)
 * and the lazy chunks holding the remaining ops, checks the newest secret against the token endpoint, and writes
 * src/providers/spotify-web/manifest.json. Any pattern that stops matching aborts the run.
 */
import { join } from "node:path";
import { nullLogger } from "../src/core/log.ts";
import { realClock } from "../src/core/net/ratelimit.ts";
import { createTokenManager, USER_AGENT } from "../src/providers/spotify-web/auth.ts";
import {
  parseManifest,
  REQUIRED_OPS,
  type SpotifyManifest,
} from "../src/providers/spotify-web/manifest.ts";
import { base32Encode, deobfuscateSecret } from "../src/providers/spotify-web/totp.ts";

const PLAYER_URL = "https://open.spotify.com/";
const OUT = join(import.meta.dir, "../src/providers/spotify-web/manifest.json");
/** Ops beyond REQUIRED_OPS, with the lazy chunk that defines them (null: the main bundle). */
const EXTRA_OPS: Record<string, string | null> = {
  addToLibrary: null,
  removeFromLibrary: null,
  addToPlaylist: null,
  removeFromPlaylist: null,
  searchDesktop: "xpui-routes-search",
  searchTracks: "xpui-routes-search",
  searchAlbums: "xpui-routes-search",
  searchArtists: "xpui-routes-search",
};

function fail(msg: string): never {
  console.error(`spotify-manifest: ${msg}`);
  process.exit(1);
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT } });
  if (!res.ok) fail(`GET ${url}: HTTP ${res.status}`);
  return res.text();
}

function must(m: RegExpMatchArray | null, what: string): RegExpMatchArray {
  if (!m) fail(`pattern for ${what} no longer matches; the web player changed`);
  return m;
}

/** Value of a JS string literal body (no quotes) as the minifier writes it. */
function unescapeJs(body: string): string {
  const simple: Record<string, string> = {
    n: "\n",
    t: "\t",
    r: "\r",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0",
  };
  return body.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g,
    (_m, cp?: string, u4?: string, x2?: string, ch?: string) => {
      const hex = cp ?? u4 ?? x2;
      if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
      return ch === undefined ? "" : (simple[ch] ?? ch);
    },
  );
}

function clientVersion(html: string): string {
  const b64 = must(
    html.match(/<script id="appServerConfig" type="text\/plain">([A-Za-z0-9+/=]+)<\/script>/),
    "appServerConfig",
  )[1];
  const config: unknown = JSON.parse(Buffer.from(b64 ?? "", "base64").toString("utf8"));
  const v =
    config && typeof config === "object" && "clientVersion" in config
      ? config.clientVersion
      : undefined;
  if (typeof v !== "string" || !v) fail("appServerConfig has no clientVersion");
  return v;
}

const LITERAL = String.raw`'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|\[[\d,]*\]`;
const ENTRY_RE = new RegExp(String.raw`\{secret:(${LITERAL}),version:(\d+)\}`, "g");
const TABLE_RE = new RegExp(
  String.raw`\[(?:\{secret:(?:${LITERAL}),version:\d+\},?)+\]\.map\(([\s\S]{0,400})`,
);

function secrets(bundle: string): SpotifyManifest["totp"] {
  const table = must(bundle.match(TABLE_RE), "the TOTP secret table");
  // The derivation in deobfuscateSecret: char code XOR (index % 33 + 9).
  if (!/\^\w+%33\+9/.test(table[1] ?? "")) fail("the TOTP secret derivation changed");
  const out: SpotifyManifest["totp"] = [];
  for (const [, lit = "", version] of table[0].matchAll(ENTRY_RE)) {
    const raw = lit.startsWith("[")
      ? lit.slice(1, -1).split(",").filter(Boolean).map(Number)
      : unescapeJs(lit.slice(1, -1));
    out.push({ v: Number(version), s: base32Encode(deobfuscateSecret(raw)) });
  }
  if (out.length === 0) fail("the TOTP secret table is empty");
  return out.sort((a, b) => b.v - a.v);
}

function ops(bundle: string, into: Record<string, string>): void {
  for (const [, name = "", hash = ""] of bundle.matchAll(
    /"(\w+)","(?:query|mutation)","([0-9a-f]{64})"/g,
  )) {
    const seen = into[name];
    if (seen && seen !== hash)
      console.warn(`spotify-manifest: ${name} has two hashes; keeping the first`);
    into[name] ??= hash;
  }
}

/** URL of a lazy chunk by name, from the webpack chunk-id → name / → hash maps in the main bundle. */
function chunkUrl(bundle: string, name: string): string {
  const base = must(bundle.match(/\.p="(https:\/\/[^"]+\/)"/), "the webpack public path")[1];
  const maps = must(
    bundle.match(
      /\.u=\w+=>""\+\(\(\{([^}]*)\}\)\[\w+\]\|\|\w+\)\+"\."\+\(\{([^}]*)\}\)\[\w+\]\+"\.js"/,
    ),
    "the webpack chunk maps",
  );
  const id = maps[1]?.match(new RegExp(`(\\d+):"${name}"`))?.[1];
  const hash = id && maps[2]?.match(new RegExp(`(?:^|,)${id}:"([0-9a-f]+)"`))?.[1];
  if (!hash) fail(`chunk ${name} isn't in the chunk maps`);
  return `${base}${name}.${hash}.js`;
}

const html = await get(PLAYER_URL);
const mainUrl = must(
  html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/),
  "the main web-player bundle URL",
)[0];
const bundle = await get(mainUrl);

const found: Record<string, string> = {};
ops(bundle, found);
const wanted = [...REQUIRED_OPS, ...Object.keys(EXTRA_OPS)];
const chunks = new Set(
  Object.entries(EXTRA_OPS)
    .filter(([op]) => !found[op])
    .flatMap(([, chunk]) => (chunk ? [chunk] : [])),
);
for (const chunk of chunks) ops(await get(chunkUrl(bundle, chunk)), found);
const missing = wanted.filter((op) => !found[op]);
if (missing.length > 0) fail(`operations not found in the bundles: ${missing.join(", ")}`);

const manifest = parseManifest({
  schema: 1,
  updated: new Date().toISOString().slice(0, 10),
  clientVersion: clientVersion(html),
  totp: secrets(bundle),
  ops: Object.fromEntries(wanted.sort().map((op) => [op, found[op]])),
});

// The newest secret must mint a token, or the derivation/secret extraction is wrong.
const token = await createTokenManager({
  cookies: [],
  manifest: () => manifest,
  fetch,
  clock: realClock,
  acquire: async () => {},
  log: nullLogger,
})
  .accessToken()
  .catch((e: unknown) => fail(`the extracted TOTP secret doesn't work: ${String(e)}`));
if (!token.value) fail("token endpoint returned no token");

await Bun.write(OUT, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(
  `spotify-manifest: wrote ${OUT} (client ${manifest.clientVersion}, totp v${manifest.totp[0]?.v}, ${Object.keys(manifest.ops).length} ops)`,
);
