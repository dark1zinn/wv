import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BUNDLED_SOURCES,
  changelogSection,
  parseSha256sums,
  sha256sums,
  type TargetHashes,
  tar,
  targz,
  thirdPartyNotices,
  updateFormula,
  updatePkgbuild,
  updateSrcinfo,
} from "../../../scripts/release-lib.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const enc = (s: string) => new TextEncoder().encode(s);

test("tarballs are byte-identical across runs and unpack with modes and contents intact", async () => {
  const long = `${"d".repeat(60)}/${"f".repeat(70)}`;
  const entries = [
    { path: "top/wv", data: enc("#!/bin/sh\necho hi\n"), mode: 0o755 },
    { path: "top/", mode: 0o755 },
    { path: `top/${long}`, data: new Uint8Array(1000).fill(7), mode: 0o644 },
  ];
  const a = targz(entries, 1_700_000_000);
  expect(targz([...entries].reverse(), 1_700_000_000)).toEqual(a);

  const files = await new Bun.Archive(a).files();
  expect([...files.keys()].sort()).toEqual([`top/${long}`, "top/wv"]);
  expect(await files.get("top/wv")!.text()).toBe("#!/bin/sh\necho hi\n");
  expect((await files.get(`top/${long}`)!.bytes()).length).toBe(1000);

  // GNU/BSD tar agree on owner, mode and mtime.
  const listing = Bun.spawnSync(["tar", "-tvf", "-", "--numeric-owner"], {
    stdin: tar(entries, 1_700_000_000),
    env: { TZ: "UTC", PATH: process.env.PATH ?? "" },
  });
  expect(listing.exitCode).toBe(0);
  const lines = listing.stdout.toString().trim().split("\n");
  expect(lines[0]).toMatch(/^drwxr-xr-x 0\/0 +0 2023-11-14 22:13 top\/$/);
  expect(lines.find((l) => l.endsWith("top/wv"))).toMatch(/^-rwxr-xr-x 0\/0 /);
});

test("SHA256SUMS round-trips and rejects malformed lines", () => {
  const body = sha256sums(
    new Map([
      ["b.tar.gz", enc("b")],
      ["a.tar.gz", enc("a")],
    ]),
  );
  expect(body.split("\n")[0]).toEndWith("  a.tar.gz");
  expect(parseSha256sums(body).get("b.tar.gz")).toBe(
    "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d",
  );
  expect(() => parseSha256sums("deadbeef  a.tar.gz\n")).toThrow("malformed");
});

test("changelog notes stop at the next version and at link references", () => {
  const log = `# Changelog

## [Unreleased]

## [0.2.0] - 2027-01-02

### Fixed

- Thing.

## [0.1.0] - 2026-12-22

- First.

[0.2.0]: https://example.invalid/v0.2.0
`;
  expect(changelogSection(log, "0.2.0")).toBe("### Fixed\n\n- Thing.\n");
  expect(changelogSection(log, "0.1.0")).toBe("- First.\n");
  expect(changelogSection(log, "0.3.0")).toBeNull();
  expect(changelogSection(log, "Unreleased")).toBeNull();
});

test("the CHANGELOG has notes for package.json's version", () => {
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(
    changelogSection(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version),
  ).not.toBeNull();
});

test("the AUR and Homebrew files take a new version and every architecture's hash", () => {
  const hashes: TargetHashes = {
    "linux-x64": "1".repeat(64),
    "linux-arm64": "2".repeat(64),
    "darwin-x64": "3".repeat(64),
    "darwin-arm64": "4".repeat(64),
  };
  const read = (p: string) => readFileSync(join(ROOT, "packaging", p), "utf8");

  const pkgbuild = updatePkgbuild(read("aur/PKGBUILD"), "9.8.7", hashes);
  expect(pkgbuild).toContain("\npkgver=9.8.7\npkgrel=1\n");
  expect(pkgbuild).toContain(`sha256sums_x86_64=('${"1".repeat(64)}')`);
  expect(pkgbuild).toContain(`sha256sums_aarch64=('${"2".repeat(64)}')`);

  const srcinfo = updateSrcinfo(read("aur/.SRCINFO"), "9.8.7", hashes);
  expect(srcinfo).toContain("\tpkgver = 9.8.7\n");
  expect(srcinfo).toContain("/v9.8.7/wv-player-9.8.7-linux-arm64.tar.gz\n");
  expect(srcinfo).toContain(`\tsha256sums_aarch64 = ${"2".repeat(64)}\n`);
  expect(srcinfo).not.toContain("0.1.0");

  const formula = updateFormula(read("homebrew/wv-player.rb"), "9.8.7", hashes);
  expect(formula).toContain('  version "9.8.7"\n');
  for (const [target, hash] of Object.entries(hashes)) {
    expect(formula).toMatch(new RegExp(`-${target}\\.tar\\.gz"\\n\\s*sha256 "${hash}"`));
  }
});

test("the attached sources are the ones inside the installed OpenTUI", () => {
  const pin = (name: string) => BUNDLED_SOURCES.find((s) => s.name === name)!;
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(pin("OpenTUI").version).toBe(pkg.dependencies["@opentui/core"]);
  const native = join(ROOT, `node_modules/@opentui/core-${process.platform}-${process.arch}`);
  const notes = readFileSync(join(native, "FFMPEG-SOURCE.md"), "utf8");
  expect(notes).toContain(`- Source: ${pin("FFmpeg").url}\n`);
  expect(notes).toContain(pin("FFmpeg").sha256);
  for (const s of BUNDLED_SOURCES) {
    expect(s.asset).toContain(s.version);
    expect(s.url).toContain(s.version);
  }
});

test("every bundled package brings its license text, and one without fails the release", () => {
  const dirs = ["node_modules/@bufbuild/protobuf", "node_modules/valibot"];
  const notices = thirdPartyNotices(ROOT, dirs, "1.5.0");
  expect(notices).toContain("Copyright 2008 Google Inc.");
  expect(notices).toContain("source-ffmpeg-");
  const root = mkdtempSync(join(tmpdir(), "wv-notices-"));
  mkdirSync(join(root, "p"));
  writeFileSync(join(root, "p/package.json"), '{"name":"@x/p","version":"1.0.0","license":"MIT"}');
  expect(() => thirdPartyNotices(root, ["p"], "1.5.0")).toThrow(
    "@x/p 1.0.0 (MIT) ships no license text",
  );
  rmSync(root, { recursive: true });
});
