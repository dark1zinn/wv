#!/usr/bin/env bun
/**
 * Signs and publishes the draft release that .github/workflows/release.yml created (docs/releasing.md):
 *   bun scripts/release-publish.ts [vX.Y.Z] [--key ~/.minisign/wv.key] [--dry-run]
 * Downloads the draft's assets, checks SHA256SUMS against the archives, signs SHA256SUMS and the spotify-web manifest
 * with minisign, uploads the .minisig files, verifies the uploaded copies, updates packaging/aur and
 * packaging/homebrew with the new version and hashes, then publishes the release as the latest one (wv's manifest
 * updates download releases/latest/download/spotify-web-manifest.json). `--dry-run` skips uploading and publishing.
 *
 * GitHub access: GH_TOKEN or GITHUB_TOKEN, else `gh auth token`, else `git credential fill` for github.com.
 * `--api` and `--pubkey` exist for rehearsals against a fake API with a throwaway key.
 */
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { verifyMinisign } from "../src/core/minisign.ts";
import { parseManifest } from "../src/providers/spotify-web/manifest.ts";
import { RELEASE_PUBLIC_KEY } from "../src/providers/spotify-web/manifest-store.ts";
import {
  ARCHIVE_FILE,
  BUNDLED_SOURCES,
  archiveName,
  MANIFEST_ASSET,
  parseSha256sums,
  REPO,
  sha256,
  TARGETS,
  type TargetHashes,
  updateFormula,
  updatePkgbuild,
  updateSrcinfo,
} from "./release-lib.ts";

const root = join(import.meta.dir, "..");
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    key: { type: "string", default: join(homedir(), ".minisign", "wv.key") },
    pubkey: { type: "string", default: join(root, "packaging", "minisign.pub") },
    "dry-run": { type: "boolean", default: false },
    repo: { type: "string", default: REPO },
    api: { type: "string", default: "https://api.github.com" },
  },
});
const dryRun = values["dry-run"];
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };
const tag = positionals[0] ?? `v${version}`;
const tagVersion = tag.replace(/^v/, "");
const api = values.api.replace(/\/$/, "");
const repoApi = `${api}/repos/${values.repo}`;
const work = join(root, "dist", "publish", tag);

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function step(message: string): void {
  console.log(`✓ ${message}`);
}

function token(): string {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env) return env;
  if (Bun.which("gh")) {
    const r = Bun.spawnSync(["gh", "auth", "token", "--hostname", "github.com"], {
      stderr: "ignore",
    });
    const t = r.stdout.toString().trim();
    if (r.exitCode === 0 && t) return t;
  }
  const r = Bun.spawnSync(["git", "credential", "fill"], {
    stdin: new TextEncoder().encode("protocol=https\nhost=github.com\n\n"),
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stderr: "ignore",
  });
  const password = /^password=(.+)$/m.exec(r.stdout.toString())?.[1];
  if (r.exitCode === 0 && password) return password;
  fail(
    "no GitHub token: run `gh auth login`, set GH_TOKEN, or store a token for github.com in git's credential helper",
  );
}

const auth = { Authorization: `Bearer ${token()}`, "X-GitHub-Api-Version": "2022-11-28" };

async function github(url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: "application/vnd.github+json", ...auth, ...init.headers },
  });
  const redirected = init.redirect === "manual" && res.status >= 300 && res.status < 400;
  if (!res.ok && !redirected)
    fail(`${init.method ?? "GET"} ${url}: ${res.status} ${await res.text()}`);
  return res;
}

interface Asset {
  id: number;
  name: string;
}
interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  upload_url: string;
  html_url: string;
  assets: Asset[];
}

async function findDraft(): Promise<Release> {
  // Drafts can't be fetched by tag; they only show up in the list.
  for (let page = 1; page <= 5; page++) {
    const releases = (await (
      await github(`${repoApi}/releases?per_page=100&page=${page}`)
    ).json()) as Release[];
    const hit = releases.find((r) => r.tag_name === tag);
    if (hit) {
      if (!hit.draft) fail(`${tag} is already published (${hit.html_url})`);
      return hit;
    }
    if (releases.length < 100) break;
  }
  fail(`no draft release for ${tag}; push the tag and wait for the release workflow`);
}

/** Asset bytes; the API redirects to storage that must not get the token. */
async function download(asset: Asset): Promise<Uint8Array> {
  const res = await github(`${repoApi}/releases/assets/${asset.id}`, {
    headers: { Accept: "application/octet-stream" },
    redirect: "manual",
  });
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location) {
    const direct = await fetch(location);
    if (!direct.ok) fail(`downloading ${asset.name}: ${direct.status}`);
    return new Uint8Array(await direct.arrayBuffer());
  }
  return new Uint8Array(await res.arrayBuffer());
}

function sign(file: string, comment: string): void {
  // minisign asks for the key's password on the terminal.
  const r = Bun.spawnSync(
    ["minisign", "-S", "-s", values.key, "-m", file, "-x", `${file}.minisig`, "-t", comment],
    {
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  if (r.exitCode !== 0) fail(`minisign couldn't sign ${relative(root, file)}`);
}

/** Checks SHA256SUMS against the archives and both signatures against `publicKey`; returns the archive hashes. */
function verifyAll(files: Map<string, Uint8Array>, publicKey: string): TargetHashes {
  const sumsBody = files.get("SHA256SUMS");
  const manifest = files.get(MANIFEST_ASSET);
  if (!sumsBody || !manifest) fail(`the release lacks SHA256SUMS or ${MANIFEST_ASSET}`);
  const sums = parseSha256sums(new TextDecoder().decode(sumsBody));
  const archives = [...files.keys()].filter((n) => ARCHIVE_FILE.test(n)).sort();
  const listed = [...sums.keys()].sort();
  if (archives.join() !== listed.join())
    fail(`SHA256SUMS lists ${listed.join(", ")} but the release has ${archives.join(", ")}`);
  for (const name of archives) {
    if (sha256(files.get(name)!) !== sums.get(name)) fail(`${name} doesn't match SHA256SUMS`);
  }
  const hashes = {} as Record<(typeof TARGETS)[number], string>;
  for (const target of TARGETS) {
    const hash = sums.get(archiveName(tagVersion, target));
    if (!hash) fail(`the release lacks ${archiveName(tagVersion, target)}`);
    hashes[target] = hash;
  }
  for (const s of BUNDLED_SOURCES)
    if (sums.get(s.asset) !== s.sha256) fail(`the release lacks ${s.asset} (docs/releasing.md)`);
  parseManifest(JSON.parse(new TextDecoder().decode(manifest)));
  for (const [name, body] of [
    ["SHA256SUMS", sumsBody],
    [MANIFEST_ASSET, manifest],
  ] as const) {
    const sig = files.get(`${name}.minisig`);
    if (!sig) fail(`${name}.minisig is missing`);
    try {
      verifyMinisign(publicKey, body, new TextDecoder().decode(sig));
    } catch (e) {
      fail(`${name}.minisig doesn't verify: ${(e as Error).message}`);
    }
  }
  return hashes;
}

if (tagVersion !== version)
  fail(`${tag} isn't package.json's version ${version}; check out the tagged commit`);
if (!Bun.which("minisign")) fail("minisign isn't installed (nix develop provides it)");
if (!(await Bun.file(values.key).exists())) fail(`no minisign secret key at ${values.key} (--key)`);
const publicKey = await Bun.file(values.pubkey).text();
const releaseKey = publicKey.includes(RELEASE_PUBLIC_KEY);
if (!releaseKey && !dryRun)
  fail(
    `${values.pubkey} isn't wv's release key; wv would reject these signatures (rehearse with --dry-run)`,
  );

const draft = await findDraft();
step(`found draft ${tag} (${draft.assets.length} assets)`);

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const files = new Map<string, Uint8Array>();
for (const asset of draft.assets) {
  if (asset.name.endsWith(".minisig")) continue;
  const bytes = await download(asset);
  files.set(asset.name, bytes);
  await Bun.write(join(work, asset.name), bytes);
}
step(`downloaded ${files.size} assets to ${relative(root, work)}`);

const manifest = parseManifest(JSON.parse(new TextDecoder().decode(files.get(MANIFEST_ASSET))));
sign(join(work, "SHA256SUMS"), `wv-player ${tagVersion} SHA256SUMS`);
sign(join(work, MANIFEST_ASSET), `wv spotify-web manifest ${manifest.updated}`);
const signatures = ["SHA256SUMS.minisig", `${MANIFEST_ASSET}.minisig`];
for (const name of signatures) files.set(name, await Bun.file(join(work, name)).bytes());
const hashes = verifyAll(files, publicKey);
step("SHA256SUMS matches the archives; both signatures verify");

if (!dryRun) {
  const uploadBase = draft.upload_url.replace(/\{.*\}$/, "");
  for (const name of signatures) {
    const old = draft.assets.find((a) => a.name === name);
    if (old) await github(`${repoApi}/releases/assets/${old.id}`, { method: "DELETE" });
    await github(`${uploadBase}?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: files.get(name)!,
    });
  }
  step(`uploaded ${signatures.join(", ")}`);
  const fresh = (await (await github(`${repoApi}/releases/${draft.id}`)).json()) as Release;
  const uploaded = new Map(files);
  for (const asset of fresh.assets) {
    if (
      asset.name.endsWith(".minisig") ||
      asset.name === "SHA256SUMS" ||
      asset.name === MANIFEST_ASSET
    )
      uploaded.set(asset.name, await download(asset));
  }
  verifyAll(uploaded, publicKey);
  step("the uploaded signatures verify");
}

for (const [path, update] of [
  ["packaging/aur/PKGBUILD", updatePkgbuild],
  ["packaging/aur/.SRCINFO", updateSrcinfo],
  ["packaging/homebrew/wv-player.rb", updateFormula],
] as const) {
  const file = join(root, path);
  await Bun.write(file, update(await Bun.file(file).text(), tagVersion, hashes));
}
step("updated packaging/aur and packaging/homebrew with the version and hashes");

if (dryRun) {
  console.log(`dry run: nothing uploaded, ${tag} is still a draft`);
  process.exit(0);
}
await github(`${repoApi}/releases/${draft.id}`, {
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ draft: false, make_latest: "true" }),
});
const latest = (await (await github(`${repoApi}/releases/latest`)).json()) as Release;
if (latest.tag_name !== tag)
  fail(
    `published, but releases/latest is ${latest.tag_name}: wv update-manifests won't see ${tag}`,
  );
// Not the draft's own address: that one is temporary (`untagged-…`) and stops working here.
step(`published ${latest.html_url}`);
console.log(
  `next: commit and push packaging/ (this updates Homebrew), then push the AUR package (docs/releasing.md)`,
);
