#!/usr/bin/env bun
/**
 * Signs the bundled spotify-web manifest as a release asset (PLAN §6.3, §22): `bun scripts/sign-manifest.ts [seckey]`.
 * Writes dist/spotify-web-manifest.json and its .minisig, the two files to attach to the GitHub release
 * (`wv update-manifests` downloads them from releases/latest). Equivalent to
 *   minisign -S -s ~/.minisign/wv.key -m spotify-web-manifest.json -t "wv spotify-web manifest <updated>"
 * then checks the result against the public key embedded in wv.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { verifyMinisign } from "../src/core/minisign.ts";
import { parseManifest } from "../src/providers/spotify-web/manifest.ts";
import { RELEASE_PUBLIC_KEY } from "../src/providers/spotify-web/manifest-store.ts";

const root = join(import.meta.dir, "..");
const seckey = process.argv[2] ?? join(homedir(), ".minisign", "wv.key");
const source = join(root, "src/providers/spotify-web/manifest.json");
const outDir = join(root, "dist");
const out = join(outDir, "spotify-web-manifest.json");

const body = await Bun.file(source).bytes();
const manifest = parseManifest(JSON.parse(new TextDecoder().decode(body)));
mkdirSync(outDir, { recursive: true });
await Bun.write(out, body);

const proc = Bun.spawnSync(
  ["minisign", "-S", "-s", seckey, "-m", out, "-t", `wv spotify-web manifest ${manifest.updated}`],
  { stdio: ["inherit", "inherit", "inherit"] },
);
if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);

const { trustedComment } = verifyMinisign(
  RELEASE_PUBLIC_KEY,
  body,
  await Bun.file(`${out}.minisig`).text(),
);
console.log(`signed ${out} (${trustedComment})`);
