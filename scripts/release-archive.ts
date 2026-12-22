#!/usr/bin/env bun
/**
 * Packs built executables into release archives:
 *   bun scripts/release-archive.ts [--target linux-x64,…] [--completions-from dist/wv-<host>] [--out dist/release]
 *   bun scripts/release-archive.ts --sums [--out dist/release]
 * Each target needs dist/wv-<target> and its .packages.json from scripts/build.ts. Archives are
 * wv-player-<version>-<target>.tar.gz holding wv-player-<version>-<target>/{wv, LICENSE, README.md, CHANGELOG.md,
 * THIRD_PARTY_NOTICES.md, completions/, systemd/ or launchd/}. Every file has mode 0644/0755, owner 0:0 and the mtime
 * of SOURCE_DATE_EPOCH (default: the last commit's time), so a rebuild of the same commit gives the same archive.
 * `--sums` writes SHA256SUMS over every archive in the output directory, the attached sources included.
 */
import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ARCHIVE_FILE,
  archiveName,
  sha256sums,
  type Target,
  TARGETS,
  type TarEntry,
  targz,
  thirdPartyNotices,
} from "./release-lib.ts";

const root = join(import.meta.dir, "..");
const host = `${process.platform}-${process.arch}`;
const { values } = parseArgs({
  options: {
    target: { type: "string", default: host },
    "completions-from": { type: "string", default: join("dist", `wv-${host}`) },
    out: { type: "string", default: join("dist", "release") },
    sums: { type: "boolean", default: false },
  },
});
const outDir = resolve(root, values.out);
mkdirSync(outDir, { recursive: true });

if (values.sums) {
  const archives = new Map<string, Uint8Array>();
  for (const name of readdirSync(outDir).filter((f) => ARCHIVE_FILE.test(f)))
    archives.set(name, await Bun.file(join(outDir, name)).bytes());
  if (archives.size === 0) throw new Error(`no archives in ${outDir}`);
  await Bun.write(join(outDir, "SHA256SUMS"), sha256sums(archives));
  console.log(`✓ ${join(values.out, "SHA256SUMS")} (${archives.size} archives)`);
  process.exit(0);
}

const targets = values.target.split(",").map((t) => {
  if (!(TARGETS as readonly string[]).includes(t))
    throw new Error(`unknown target ${t}; expected one of ${TARGETS.join(", ")}`);
  return t as Target;
});
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };

function sourceDateEpoch(): number {
  const env = process.env.SOURCE_DATE_EPOCH;
  if (env) return Number.parseInt(env, 10);
  const git = Bun.spawnSync(["git", "log", "-1", "--format=%ct"], { cwd: root });
  if (git.exitCode !== 0) throw new Error("set SOURCE_DATE_EPOCH (no git history to take it from)");
  return Number.parseInt(git.stdout.toString().trim(), 10);
}
const mtime = sourceDateEpoch();

/** Completions are plain text, the same for every target: any wv that runs here generates them. */
const COMPLETIONS: [shell: string, file: string][] = [
  ["bash", "wv.bash"],
  ["zsh", "_wv"],
  ["fish", "wv.fish"],
  ["nu", "wv-completions.nu"],
];
const generator = resolve(root, values["completions-from"]);
if (!(await Bun.file(generator).exists())) {
  console.error(
    `✗ ${values["completions-from"]} is missing: build it first (bun scripts/build.ts), or pass --completions-from with a wv that runs on this machine`,
  );
  process.exit(1);
}
const completions: TarEntry[] = COMPLETIONS.map(([shell, file]) => {
  const r = Bun.spawnSync([generator, "completions", shell], {
    env: { ...process.env, NO_COLOR: "1" },
    stderr: "pipe",
  });
  if (r.exitCode !== 0 || r.stdout.length === 0)
    throw new Error(
      `${values["completions-from"]} completions ${shell} failed (exit ${r.exitCode}): ${r.stderr.toString().trim()}`,
    );
  return { path: `completions/${file}`, data: r.stdout, mode: 0o644 };
});

const read = (path: string) => Bun.file(join(root, path)).bytes();
const docs: TarEntry[] = [
  { path: "LICENSE", data: await read("LICENSE"), mode: 0o644 },
  { path: "README.md", data: await read("README.md"), mode: 0o644 },
  { path: "CHANGELOG.md", data: await read("CHANGELOG.md"), mode: 0o644 },
];

let failed = false;
for (const target of targets) {
  const exe = join(root, "dist", `wv-${target}`);
  const packagesFile = Bun.file(`${exe}.packages.json`);
  if (!(await Bun.file(exe).exists()) || !(await packagesFile.exists())) {
    failed = true;
    console.error(
      `✗ ${target}: dist/wv-${target} or its .packages.json is missing; run bun scripts/build.ts --target ${target}`,
    );
    continue;
  }
  const notices = thirdPartyNotices(root, (await packagesFile.json()) as string[], Bun.version);
  const service: TarEntry = target.startsWith("linux")
    ? { path: "systemd/wv.service", data: await read("packaging/systemd/wv.service"), mode: 0o644 }
    : {
        path: "launchd/dev.wv.daemon.plist",
        data: await read("packaging/launchd/dev.wv.daemon.plist"),
        mode: 0o644,
      };
  const files: TarEntry[] = [
    { path: "wv", data: await Bun.file(exe).bytes(), mode: 0o755 },
    { path: "THIRD_PARTY_NOTICES.md", data: new TextEncoder().encode(notices), mode: 0o644 },
    ...docs,
    ...completions,
    service,
  ];
  const top = `wv-player-${version}-${target}/`;
  const dirs = new Set([top]);
  for (const f of files) {
    const slash = f.path.lastIndexOf("/");
    if (slash > 0) dirs.add(`${top}${f.path.slice(0, slash + 1)}`);
  }
  const entries: TarEntry[] = [
    ...[...dirs].map((path) => ({ path, mode: 0o755 })),
    ...files.map((f) => ({ ...f, path: `${top}${f.path}` })),
  ];
  const name = archiveName(version, target);
  await Bun.write(join(outDir, name), targz(entries, mtime));
  const size = (Bun.file(join(outDir, name)).size / 1024 / 1024).toFixed(1);
  console.log(`✓ ${join(values.out, name)} ${size} MiB`);
}
process.exit(failed ? 1 : 0);
