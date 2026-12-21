#!/usr/bin/env bun
/**
 * Build standalone `wv` executables (PLAN D11): `bun scripts/build.ts [--target linux-x64,linux-arm64] [--no-aot]`.
 * Output: dist/wv-<target>. Defaults to the host target. AOT is used for the host target only (Bun can't
 * cross-compile AOT); cross targets embed bytecode instead.
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    target: { type: "string", default: `${process.platform}-${process.arch}` },
    "no-aot": { type: "boolean", default: false },
  },
});

type Target = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";
const KNOWN: readonly string[] = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
const targets = values.target.split(",").map((t) => {
  if (!KNOWN.includes(t))
    throw new Error(`unknown target ${t}; expected one of ${KNOWN.join(", ")}`);
  return t as Target;
});
const host = `${process.platform}-${process.arch}`;

/** Every module started with `new Worker(new URL(…, import.meta.url))` must be listed here. */
const WORKERS: string[] = [
  "src/workers/scan.ts",
  "src/workers/match.ts",
  "src/workers/download.ts",
];

let failed = false;
for (const target of targets) {
  const outfile = `dist/wv-${target}`;
  const aot = !values["no-aot"] && target === host;
  const started = performance.now();
  const result = await Bun.build({
    entrypoints: ["src/bin/wv.ts", ...WORKERS],
    target: "bun",
    minify: true,
    sourcemap: "linked",
    bytecode: !aot,
    format: "esm",
    compile: {
      target: `bun-${target}`,
      outfile,
      aot,
      // The executable must behave the same whatever directory it runs from.
      autoloadBunfig: false,
      autoloadDotenv: false,
    },
  });
  const ms = Math.round(performance.now() - started);
  for (const log of result.logs) console.error(String(log));
  if (!result.success) {
    failed = true;
    console.error(`✗ ${outfile} (${ms} ms)`);
    continue;
  }
  const size = (Bun.file(outfile).size / 1024 / 1024).toFixed(1);
  console.log(`✓ ${outfile} ${size} MiB (${aot ? "aot" : "bytecode"}) in ${ms} ms`);
  if (target === host && process.execPath.startsWith("/nix/store/")) {
    // The host binary copies this Bun's ELF interpreter (a /nix/store path); it won't run on other distros.
    console.warn(
      `  ! built with Nix's Bun: ${outfile} is for local use only, not for release (docs/adr/0001)`,
    );
  }
}
process.exit(failed ? 1 : 0);
