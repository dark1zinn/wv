/**
 * Shared by the release scripts: reproducible tarballs, checksums, changelog notes, license notices and the version
 * and hash updates of the AUR and Homebrew files. Pure functions over bytes and text, so they are unit-tested.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;
export type Target = (typeof TARGETS)[number];

export const REPO = "dark1zinn/wv";
export const MANIFEST_ASSET = "spotify-web-manifest.json";

export function archiveName(version: string, target: Target): string {
  return `wv-player-${version}-${target}.tar.gz`;
}

export interface TarEntry {
  /** Relative path; directories end with `/`. */
  path: string;
  data?: Uint8Array;
  mode: number;
}

const BLOCK = 512;

function octal(header: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1)
    throw new Error(`tar: ${value} doesn't fit ${length - 1} octal digits`);
  header.set(new TextEncoder().encode(`${text}\0`), offset);
}

function text(header: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > length) throw new Error(`tar: ${JSON.stringify(value)} is too long`);
  header.set(bytes, offset);
}

/**
 * A POSIX ustar archive with entries sorted by path, owner root:root (0:0) and every mtime set to `mtime`, so the
 * same inputs give the same bytes on every machine. (`Bun.Archive` stamps the current time.)
 */
export function tar(entries: readonly TarEntry[], mtime: number): Uint8Array<ArrayBuffer> {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const size = sorted.reduce(
    (n, e) => n + BLOCK + Math.ceil((e.data?.length ?? 0) / BLOCK) * BLOCK,
    2 * BLOCK,
  );
  const out = new Uint8Array(size);
  let at = 0;
  for (const e of sorted) {
    const dir = e.path.endsWith("/");
    const data = dir ? new Uint8Array() : (e.data ?? new Uint8Array());
    const header = out.subarray(at, at + BLOCK);
    let name = e.path;
    let prefix = "";
    if (new TextEncoder().encode(name).length > 100) {
      const cut = name.lastIndexOf("/", name.length - 2);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
    }
    text(header, 0, 100, name);
    octal(header, 100, 8, e.mode & 0o7777);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, data.length);
    octal(header, 136, 12, mtime);
    header.fill(0x20, 148, 156);
    header[156] = dir ? 0x35 : 0x30;
    text(header, 257, 8, "ustar\u000000");
    text(header, 265, 32, "root");
    text(header, 297, 32, "root");
    text(header, 345, 155, prefix);
    const sum = header.reduce((n, b) => n + b, 0);
    text(header, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    out.set(data, at + BLOCK);
    at += BLOCK + Math.ceil(data.length / BLOCK) * BLOCK;
  }
  return out;
}

/** gzip with a zero timestamp in the header (zlib's default), level 9. */
export function targz(entries: readonly TarEntry[], mtime: number): Uint8Array {
  return Bun.gzipSync(tar(entries, mtime), { level: 9 });
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `sha256sum` format, sorted by file name. */
export function sha256sums(files: ReadonlyMap<string, Uint8Array>): string {
  return [...files.keys()]
    .sort()
    .map((name) => `${sha256(files.get(name)!)}  ${name}\n`)
    .join("");
}

/** File name → hash from a SHA256SUMS text; malformed lines throw. */
export function parseSha256sums(body: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of body.split("\n")) {
    if (line === "") continue;
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line);
    if (!m) throw new Error(`SHA256SUMS: malformed line ${JSON.stringify(line)}`);
    sums.set(m[2]!, m[1]!);
  }
  return sums;
}

/**
 * The CHANGELOG section of `version` (Keep a Changelog: `## [0.1.0] - 2026-12-22`), without its heading. Null when
 * there is none or it is empty.
 */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return null;
  let end = lines.findIndex(
    (l, i) => i > start && (l.startsWith("## ") || /^\[[^\]]+\]: /.test(l)),
  );
  if (end < 0) end = lines.length;
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  return body === "" ? null : `${body}\n`;
}

/** Files SHA256SUMS covers: the archives and the attached sources. */
export const ARCHIVE_FILE = /\.tar\.(gz|xz)$/;

/**
 * Source code attached to every release. OpenTUI's native library, which the executable embeds, statically links FFmpeg
 * (LGPL-2.1-or-later): whoever gets the executable must be offered FFmpeg's source from the same place, and what is
 * needed to build the library with a changed one, which is OpenTUI's source. A test compares these with the installed
 * OpenTUI, so upgrading it means updating them.
 */
export const BUNDLED_SOURCES = [
  {
    name: "FFmpeg",
    version: "9.0.2",
    asset: "source-ffmpeg-9.0.2.tar.xz",
    url: "https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz",
    sha256: "8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e",
  },
  {
    name: "OpenTUI",
    version: "0.9.19",
    asset: "source-opentui-0.9.19.tar.gz",
    url: "https://github.com/anomalyco/opentui/archive/refs/tags/v0.9.19.tar.gz",
    sha256: "5f0f2d5cd4334d75a6c856454576013701f003c9b74a6bff55c65d67580899b6",
  },
] as const;

/** License texts of packages that ship none: `packaging/licenses/<name with / as __>.txt`. */
const LICENSE_OVERRIDES = "packaging/licenses";

/** Also the source pointers and patent grants some licenses require (OpenTUI embeds FFmpeg under the LGPL). */
const LICENSE_FILE = /^(licen[cs]e|copying|notice|patents|authors)(\.|-|$)|^ffmpeg-source\.md$/i;

interface PackageInfo {
  name: string;
  version: string;
  license: string;
  source: string;
  texts: string[];
}

/** npm's `repository` shorthands (`owner/repo`, `github:owner/repo`) and git URLs as a browsable link. */
function sourceUrl(repository: string | { url?: string } | undefined, name: string): string {
  const raw = (typeof repository === "string" ? repository : repository?.url) ?? "";
  const url = raw
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/^git:\/\//, "https://");
  if (/^https?:\/\//.test(url)) return url;
  const short = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(url);
  return short ? `https://github.com/${short[1]}` : `https://www.npmjs.com/package/${name}`;
}

function readPackage(root: string, dir: string): PackageInfo {
  const pkg = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    license?: string | { type?: string };
    repository?: string | { url?: string };
  };
  const license =
    typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? "unspecified");
  const texts = readdirSync(join(root, dir))
    .filter((f) => LICENSE_FILE.test(f))
    .sort()
    .map((f) => readFileSync(join(root, dir, f), "utf8").trim());
  if (texts.length === 0) {
    const file = join(root, LICENSE_OVERRIDES, `${pkg.name.replace("/", "__")}.txt`);
    if (!existsSync(file))
      throw new Error(
        `${pkg.name} ${pkg.version} (${license}) ships no license text; put it in ${LICENSE_OVERRIDES}/`,
      );
    texts.push(readFileSync(file, "utf8").trim());
  }
  return {
    name: pkg.name,
    version: pkg.version,
    license,
    source: sourceUrl(pkg.repository, pkg.name),
    texts,
  };
}

/**
 * THIRD_PARTY_NOTICES.md for an executable: the Bun runtime it embeds, then every bundled package (deduplicated by
 * name and version) with its license text.
 */
export function thirdPartyNotices(
  root: string,
  packageDirs: readonly string[],
  bunVersion: string,
): string {
  const seen = new Map<string, PackageInfo>();
  for (const dir of packageDirs) {
    const info = readPackage(root, dir);
    seen.set(`${info.name}@${info.version}`, info);
  }
  const sections = [...seen.keys()].sort().map((key) => {
    const p = seen.get(key)!;
    const body = p.texts
      .map((t) => `\`\`\`text\n${t.replaceAll("```", "'''")}\n\`\`\``)
      .join("\n\n");
    return `## ${p.name} ${p.version}\n\n- License: ${p.license}\n- Source: ${p.source}\n\n${body}\n`;
  });
  return `# Third-party notices

The \`wv\` executable embeds the Bun runtime and the JavaScript packages below.

## Source code of the LGPL parts

OpenTUI's native library contains FFmpeg under the LGPL 2.1 or later (its text is below, under \`@opentui/core-…\`).
The source code of both is attached to the wv release this file came with, at https://github.com/dark1zinn/wv/releases:

${BUNDLED_SOURCES.map((s) => `- ${s.name} ${s.version}: \`${s.asset}\``).join("\n")}

To use a changed FFmpeg: build OpenTUI's native library from that source (its \`packages/native\` directory explains
how), put the result in place of \`node_modules/@opentui/core-<platform>/\` in a checkout of wv, and build wv with
\`bun run build\`.

## Bun ${bunVersion}

License: MIT. Bun statically links third-party libraries under their own licenses (JavaScriptCore under LGPL-2.0,
SQLite in the public domain, and others), listed at https://bun.com/docs/project/licensing.
The source code is at https://github.com/oven-sh/bun/tree/bun-v${bunVersion}.

${sections.join("\n")}`;
}

/** Hashes per AUR/Homebrew architecture, by release target. */
export type TargetHashes = Readonly<Record<Target, string>>;

const AUR_ARCH: Partial<Record<Target, string>> = {
  "linux-x64": "x86_64",
  "linux-arm64": "aarch64",
};

/** PKGBUILD for a new version: pkgver, pkgrel back to 1, and each architecture's sha256. */
export function updatePkgbuild(pkgbuild: string, version: string, hashes: TargetHashes): string {
  let out = replaceRequired(pkgbuild, /^pkgver=.*$/m, `pkgver=${version}`);
  out = replaceRequired(out, /^pkgrel=.*$/m, "pkgrel=1");
  for (const [target, arch] of Object.entries(AUR_ARCH)) {
    out = replaceRequired(
      out,
      new RegExp(`^sha256sums_${arch}=\\(.*\\)$`, "m"),
      `sha256sums_${arch}=('${hashes[target as Target]}')`,
    );
  }
  return out;
}

/** .SRCINFO to match `updatePkgbuild` (what `makepkg --printsrcinfo` would print for it). */
export function updateSrcinfo(srcinfo: string, version: string, hashes: TargetHashes): string {
  const old = /^\tpkgver = (.+)$/m.exec(srcinfo)?.[1];
  if (!old) throw new Error(".SRCINFO has no pkgver");
  let out = srcinfo.replaceAll(old, version);
  out = replaceRequired(out, /^\tpkgrel = .*$/m, "\tpkgrel = 1");
  for (const [target, arch] of Object.entries(AUR_ARCH)) {
    out = replaceRequired(
      out,
      new RegExp(`^\\tsha256sums_${arch} = .*$`, "m"),
      `\tsha256sums_${arch} = ${hashes[target as Target]}`,
    );
  }
  return out;
}

/** The Homebrew formula for a new version: `version` and the sha256 that follows each target's url. */
export function updateFormula(formula: string, version: string, hashes: TargetHashes): string {
  let out = replaceRequired(formula, /^(\s*)version ".*"$/m, `$1version "${version}"`);
  for (const target of TARGETS) {
    out = replaceRequired(
      out,
      new RegExp(`(-${target}\\.tar\\.gz"\\n\\s*sha256 )"[0-9a-f]*"`),
      `$1"${hashes[target]}"`,
    );
  }
  return out;
}

function replaceRequired(s: string, pattern: RegExp, replacement: string): string {
  if (!pattern.test(s)) throw new Error(`packaging file: no match for ${pattern}`);
  return s.replace(pattern, replacement);
}
