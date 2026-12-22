#!/usr/bin/env bun
/**
 * Checks a release tag and prints its notes: `bun scripts/release-notes.ts v0.1.0 > notes.md`.
 * Fails unless the tag is `v` + package.json's version and CHANGELOG.md has a non-empty section for that version.
 */
import { join } from "node:path";
import { changelogSection, REPO } from "./release-lib.ts";

const root = join(import.meta.dir, "..");
const tag = process.argv[2];
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };

if (!tag) {
  console.error("usage: bun scripts/release-notes.ts vX.Y.Z");
  process.exit(2);
}
if (tag !== `v${version}`) {
  console.error(
    `✗ tag ${tag} doesn't match package.json's version ${version} (expected v${version})`,
  );
  process.exit(1);
}
const section = changelogSection(await Bun.file(join(root, "CHANGELOG.md")).text(), version);
if (!section) {
  console.error(
    `✗ CHANGELOG.md has no entry for ${version} (a "## [${version}] - YYYY-MM-DD" section)`,
  );
  process.exit(1);
}
// The guide on main, not at the tag: packages and their commands change after a release.
const notes = `${section}
Install: https://github.com/${REPO}/blob/main/docs/install/README.md. Check downloads with \`sha256sum -c --ignore-missing SHA256SUMS\` and
\`minisign -Vm SHA256SUMS -P ${(await Bun.file(join(root, "packaging/minisign.pub")).text()).split("\n")[1]?.trim()}\`.
macOS builds are experimental.
`;
process.stdout.write(notes);
