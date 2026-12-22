import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as v from "valibot";
import type { Logger } from "../core/log.ts";

/**
 * wv-managed binaries in `<data>/bin` (PLAN §9.3): the official yt-dlp standalone build and a pinned
 * quickjs-ng. Downloads are hashed while streaming to disk, verified, then renamed into place.
 */

export type ManagedName = "yt-dlp" | "qjs";

export interface ManagedEntry {
  name: ManagedName;
  version: string;
  sha256: string;
  /** Download URL for installs; the update channel after a yt-dlp self-update. */
  source: string;
  installedAt: number;
}

export interface ManagedDeps {
  binDir: string;
  platform: NodeJS.Platform;
  arch: string;
  fetch: typeof fetch;
  log?: Logger;
  now?: () => number;
  /** Linux libc is musl; detected from `/lib/ld-musl-*` when omitted. */
  musl?: boolean;
}

/** Deps for the running process (real network, host platform). */
export function systemManagedDeps(binDir: string): ManagedDeps {
  return { binDir, platform: process.platform, arch: process.arch, fetch };
}

export type ManagedToolErrorKind = "unsupported-platform" | "network" | "checksum" | "io";

export class ManagedToolError extends Error {
  constructor(
    readonly kind: ManagedToolErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ManagedToolError";
  }
}

export const QJS_PIN: {
  version: string;
  assets: Record<string, { file: string; sha256: string }>;
} = {
  version: "0.18.0",
  assets: {
    "linux-x64": {
      file: "qjs-linux-x86_64",
      sha256: "85ded23b9fabe8c1644fc40a8d2bbdd71157affcbd807359c618cc717ee24d7d",
    },
    "linux-arm64": {
      file: "qjs-linux-aarch64",
      sha256: "2c005c7171424a598d31c53c8dc4a0ae2e4958eb6fbb37908c885a307c78187c",
    },
    "darwin-arm64": {
      file: "qjs-darwin-arm64",
      sha256: "91fe89916d3b0a6c01c4dc8382a99c3c1fd91ecfc214aa81ca051902bcce590d",
    },
    "darwin-x64": {
      file: "qjs-darwin-x86_64",
      sha256: "fa2c5dc78095daff566b32fab995ced12927875253b84216b91b834af2ef2b74",
    },
  },
};

const QJS_BASE = "https://github.com/quickjs-ng/quickjs/releases/download";
const YTDLP_LATEST = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const YTDLP_BASE = "https://github.com/yt-dlp/yt-dlp/releases/download";
const YTDLP_SUMS = "SHA2-256SUMS";
const UPDATE_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 10_000;

const YTDLP_ASSETS: Record<string, string> = {
  "linux-x64": "yt-dlp_linux",
  "linux-arm64": "yt-dlp_linux_aarch64",
  "linux-x64-musl": "yt-dlp_musllinux",
  "linux-arm64-musl": "yt-dlp_musllinux_aarch64",
  "darwin-x64": "yt-dlp_macos",
  "darwin-arm64": "yt-dlp_macos",
};

function detectMusl(): boolean {
  try {
    return readdirSync("/lib").some((n) => n.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

/** Release asset of the yt-dlp standalone build for this platform. */
export function ytdlpAsset(deps: Pick<ManagedDeps, "platform" | "arch" | "musl">): string {
  const musl = deps.platform === "linux" && (deps.musl ?? detectMusl());
  const key = `${deps.platform}-${deps.arch}${musl ? "-musl" : ""}`;
  const asset = YTDLP_ASSETS[key];
  if (!asset) throw unsupported("yt-dlp", deps);
  return asset;
}

function qjsAsset(deps: Pick<ManagedDeps, "platform" | "arch">): { file: string; sha256: string } {
  const asset = QJS_PIN.assets[`${deps.platform}-${deps.arch}`];
  if (!asset) throw unsupported("qjs", deps);
  return asset;
}

const unsupported = (name: ManagedName, d: Pick<ManagedDeps, "platform" | "arch">) =>
  new ManagedToolError(
    "unsupported-platform",
    `no prebuilt ${name} for ${d.platform}-${d.arch}; install it with your package manager`,
  );

// ---------------------------------------------------------------------------------------------
// Manifest

const EntrySchema = v.object({
  name: v.picklist(["yt-dlp", "qjs"]),
  version: v.string(),
  sha256: v.string(),
  source: v.string(),
  installedAt: v.number(),
});
const ManifestSchema = v.array(EntrySchema);

const manifestPath = (binDir: string) => join(binDir, "manifest.json");

/** `<binDir>/manifest.json`; [] when missing or corrupt. */
export function readManifest(binDir: string): ManagedEntry[] {
  try {
    const parsed = v.safeParse(
      ManifestSchema,
      JSON.parse(readFileSync(manifestPath(binDir), "utf8")),
    );
    return parsed.success ? parsed.output : [];
  } catch {
    return [];
  }
}

/** Read-modify-write is synchronous, so concurrent installs in one process can't lose entries. */
function putManifestEntry(binDir: string, entry: ManagedEntry): void {
  const entries = readManifest(binDir).filter((e) => e.name !== entry.name);
  entries.push(entry);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const tmp = join(binDir, `.manifest.json.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, manifestPath(binDir));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw ioError(`can't write ${manifestPath(binDir)}`, e);
  }
}

const ioError = (msg: string, e: unknown) =>
  new ManagedToolError("io", `${msg}: ${(e as Error).message}`, { cause: e });

// ---------------------------------------------------------------------------------------------
// Download

async function get(deps: ManagedDeps, url: string, accept?: string): Promise<Response> {
  let res: Response;
  try {
    res = await deps.fetch(url, {
      redirect: "follow",
      headers: accept ? { accept } : {},
    });
  } catch (e) {
    throw new ManagedToolError("network", `GET ${url}: ${(e as Error).message}`, { cause: e });
  }
  if (!res.ok) {
    const hint = res.status === 403 || res.status === 429 ? " (GitHub rate limit?)" : "";
    throw new ManagedToolError("network", `GET ${url}: HTTP ${res.status}${hint}`);
  }
  return res;
}

/**
 * Linux refuses to run a file (ETXTBSY) while any process has it open for writing. A child that wv starts at the moment
 * the download is written holds a copy of that descriptor until it runs its own program, so a tool used right after
 * its install could fail for no visible reason.
 */
async function untilRunnable(path: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const p = Bun.spawn([path, "--version"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      p.kill("SIGKILL");
      await p.exited;
      return;
    } catch (e) {
      // Anything else (a wrong architecture, say) shows when the tool is used.
      if (!(e instanceof Error && "code" in e && e.code === "ETXTBSY")) return;
    }
    await Bun.sleep(20);
  }
}

/** Stream `url` into `<binDir>/.<name>.partial-<pid>`, verify, chmod 0755 and rename over `<binDir>/<name>`. */
async function downloadVerified(
  deps: ManagedDeps,
  name: ManagedName,
  url: string,
  sha256: string,
): Promise<string> {
  try {
    mkdirSync(deps.binDir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw ioError(`can't create ${deps.binDir}`, e);
  }
  const res = await get(deps, url);
  if (!res.body) throw new ManagedToolError("network", `GET ${url}: empty body`);
  const partial = join(deps.binDir, `.${name}.partial-${process.pid}`);
  const target = join(deps.binDir, name);
  const hasher = new Bun.CryptoHasher("sha256");
  try {
    const sink = Bun.file(partial).writer();
    try {
      for await (const chunk of res.body) {
        hasher.update(chunk);
        sink.write(chunk);
      }
    } finally {
      await sink.end();
    }
  } catch (e) {
    rmSync(partial, { force: true });
    throw new ManagedToolError("network", `downloading ${url}: ${(e as Error).message}`, {
      cause: e,
    });
  }
  const actual = hasher.digest("hex");
  if (actual !== sha256.toLowerCase()) {
    rmSync(partial, { force: true });
    throw new ManagedToolError(
      "checksum",
      `${url}: SHA-256 mismatch (expected ${sha256}, got ${actual})`,
    );
  }
  try {
    chmodSync(partial, 0o755);
    await untilRunnable(partial);
    renameSync(partial, target);
  } catch (e) {
    rmSync(partial, { force: true });
    throw ioError(`can't install ${target}`, e);
  }
  return target;
}

const ReleaseSchema = v.object({
  tag_name: v.string(),
  assets: v.array(v.object({ name: v.string() })),
});

/** Parse `sha256sum` output (`<hex>  <file>` or `<hex> *<file>`). */
function parseSums(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (m) out[m[2]!] = m[1]!.toLowerCase();
  }
  return out;
}

async function installYtdlp(deps: ManagedDeps): Promise<ManagedEntry & { path: string }> {
  const asset = ytdlpAsset(deps);
  const raw = await get(deps, YTDLP_LATEST, "application/vnd.github+json").then((r) =>
    r.json().catch(() => null),
  );
  const release = v.safeParse(ReleaseSchema, raw);
  if (!release.success)
    throw new ManagedToolError("network", `${YTDLP_LATEST}: unexpected response`);
  const tag = release.output.tag_name;
  const names = release.output.assets.map((a) => a.name);
  for (const want of [asset, YTDLP_SUMS]) {
    if (!names.includes(want))
      throw new ManagedToolError("network", `yt-dlp ${tag} has no ${want} asset`);
  }
  const sums = parseSums(
    await get(deps, `${YTDLP_BASE}/${tag}/${YTDLP_SUMS}`).then((r) => r.text()),
  );
  const sha256 = sums[asset];
  if (!sha256)
    throw new ManagedToolError("checksum", `yt-dlp ${tag}: ${YTDLP_SUMS} doesn't list ${asset}`);
  const source = `${YTDLP_BASE}/${tag}/${asset}`;
  deps.log?.info("installing managed tool", { name: "yt-dlp", version: tag, source });
  const path = await downloadVerified(deps, "yt-dlp", source, sha256);
  return record(deps, { name: "yt-dlp", version: tag, sha256, source }, path);
}

async function installQjs(deps: ManagedDeps): Promise<ManagedEntry & { path: string }> {
  const { file, sha256 } = qjsAsset(deps);
  const source = `${QJS_BASE}/v${QJS_PIN.version}/${file}`;
  deps.log?.info("installing managed tool", { name: "qjs", version: QJS_PIN.version, source });
  const path = await downloadVerified(deps, "qjs", source, sha256);
  return record(deps, { name: "qjs", version: QJS_PIN.version, sha256, source }, path);
}

function record(
  deps: ManagedDeps,
  e: Omit<ManagedEntry, "installedAt">,
  path: string,
): ManagedEntry & { path: string } {
  const entry: ManagedEntry = { ...e, installedAt: (deps.now ?? Date.now)() };
  putManifestEntry(deps.binDir, entry);
  return { ...entry, path };
}

// ---------------------------------------------------------------------------------------------
// Public API

/** Download, verify and install `name` into `deps.binDir`, replacing any existing copy. */
export async function installTool(
  name: ManagedName,
  deps: ManagedDeps,
): Promise<ManagedEntry & { path: string }> {
  return name === "yt-dlp" ? installYtdlp(deps) : installQjs(deps);
}

const inflight = new Map<string, Promise<string>>();

/** Install when missing from binDir; concurrent callers share one download (single-flight per name). */
export async function ensureTool(name: ManagedName, deps: ManagedDeps): Promise<string> {
  const path = join(deps.binDir, name);
  if (existsSync(path)) return path;
  const key = `${deps.binDir}\0${name}`;
  let p = inflight.get(key);
  if (!p) {
    p = installTool(name, deps)
      .then((e) => e.path)
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

async function run(argv: string[], timeout: number): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: `${stdout}\n${stderr}` };
  } catch (e) {
    throw ioError(`can't run ${argv[0]}`, e);
  }
}

async function ytdlpVersion(path: string): Promise<string | null> {
  const r = await run([path, "--version"], VERSION_TIMEOUT_MS);
  return /^(\d{4}\.\d{2}\.\d{2}(?:\.\d+)?)/m.exec(r.out)?.[1] ?? null;
}

/** `yt-dlp -U --update-to <channel>` on the managed copy, then refresh its manifest entry. */
async function selfUpdateYtdlp(
  deps: ManagedDeps,
  path: string,
  channel: "stable" | "nightly",
  from: string | null,
): Promise<{ from: string | null; to: string; changed: boolean }> {
  deps.log?.info("updating managed tool", { name: "yt-dlp", channel, from });
  const r = await run([path, "-U", "--update-to", channel], UPDATE_TIMEOUT_MS);
  const to = await ytdlpVersion(path);
  if (!to) throw new ManagedToolError("io", `${path} doesn't report a version after -U`);
  if (r.code !== 0 && to === from) {
    const why = r.out.trim().split("\n").filter(Boolean).at(-1) ?? `exit ${r.code}`;
    throw new ManagedToolError("network", `yt-dlp -U failed: ${why}`);
  }
  const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  const entry: ManagedEntry = {
    name: "yt-dlp",
    version: to,
    sha256,
    source: channel,
    installedAt: (deps.now ?? Date.now)(),
  };
  if (to !== from || readManifest(deps.binDir).every((e) => e.name !== "yt-dlp"))
    putManifestEntry(deps.binDir, entry);
  return { from, to, changed: to !== from };
}

/**
 * yt-dlp: self-update the managed copy to `channel` (install it when missing).
 * qjs: reinstall when the installed version isn't QJS_PIN.version.
 */
export async function updateTool(
  name: ManagedName,
  deps: ManagedDeps & { channel?: "stable" | "nightly" },
): Promise<{ from: string | null; to: string; changed: boolean }> {
  const path = join(deps.binDir, name);
  const entry = readManifest(deps.binDir).find((e) => e.name === name);
  const present = existsSync(path);
  if (name === "qjs") {
    if (present && entry?.version === QJS_PIN.version)
      return { from: entry.version, to: entry.version, changed: false };
    const installed = await installQjs(deps);
    const from = present ? (entry?.version ?? null) : null;
    return { from, to: installed.version, changed: true };
  }
  const channel = deps.channel ?? "stable";
  if (!present) {
    const installed = await installYtdlp(deps);
    if (channel === "stable") return { from: null, to: installed.version, changed: true };
    const r = await selfUpdateYtdlp(deps, installed.path, channel, installed.version);
    return { from: null, to: r.to, changed: true };
  }
  const from = entry?.version ?? (await ytdlpVersion(path));
  return selfUpdateYtdlp(deps, path, channel, from);
}
