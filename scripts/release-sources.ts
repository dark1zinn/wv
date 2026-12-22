#!/usr/bin/env bun
/**
 * Downloads the source code that a release has to offer next to its executables (BUNDLED_SOURCES in release-lib.ts)
 * into the release directory: `bun scripts/release-sources.ts [--out dist/release]`. The hashes are pinned, so a
 * changed or truncated download fails.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BUNDLED_SOURCES, sha256 } from "./release-lib.ts";

const { values } = parseArgs({
  options: { out: { type: "string", default: join("dist", "release") } },
});
const outDir = resolve(import.meta.dir, "..", values.out);
mkdirSync(outDir, { recursive: true });

for (const s of BUNDLED_SOURCES) {
  const file = Bun.file(join(outDir, s.asset));
  if (!((await file.exists()) && sha256(await file.bytes()) === s.sha256)) {
    const res = await fetch(s.url, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`${s.url}: HTTP ${res.status}`);
    const body = await res.bytes();
    const hash = sha256(body);
    if (hash !== s.sha256) throw new Error(`${s.url}: expected SHA-256 ${s.sha256}, got ${hash}`);
    await Bun.write(file, body);
  }
  console.log(
    `✓ ${join(values.out, s.asset)} ${(Bun.file(join(outDir, s.asset)).size / 1024 / 1024).toFixed(1)} MiB`,
  );
}
