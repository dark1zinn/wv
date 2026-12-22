#!/usr/bin/env bun
/**
 * Build standalone `wv` executables (PLAN D11): `bun scripts/build.ts [--target linux-x64,linux-arm64] [--no-aot]`.
 * Output: dist/wv-<target>, plus dist/wv-<target>.packages.json listing the node_modules packages bundled into it
 * (scripts/release-archive.ts writes their license notices). Defaults to the host target. AOT is used for the host
 * target only (Bun can't cross-compile AOT); cross targets embed bytecode instead. Cross targets need every
 * platform's OpenTUI native package: `bun install --cpu='*' --os='*'`.
 */
import { parseArgs } from "node:util";
import solidTransformPlugin from "@opentui/solid/bun-plugin";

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

/**
 * OpenTUI loads its native library from `@opentui/core-<platform>`, one import per platform; the bundler resolves
 * every branch, so all but the target's package are external (docs/adr/0001 S0.1). The runtime JSX plugin module is
 * external too: the plugin below compiles .tsx at build time and src/tui/index.ts skips it when compiled.
 */
const OPENTUI_NATIVES = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-arm64-musl",
  "linux-x64",
  "linux-x64-musl",
  "win32-arm64",
  "win32-x64",
].map((p) => `@opentui/core-${p}`);

function externalsFor(target: Target): string[] {
  return [
    ...OPENTUI_NATIVES.filter((p) => p !== `@opentui/core-${target}`),
    "@opentui/solid/bun-plugin",
  ];
}

/** Package directories (`node_modules/<name>`, innermost for nested ones) that bundled input files come from. */
function bundledPackages(inputs: string[]): string[] {
  const dirs = new Set<string>();
  for (const input of inputs) {
    const at = input.lastIndexOf("node_modules/");
    if (at < 0) continue;
    const parts = input.slice(at + "node_modules/".length).split("/");
    const name = parts[0]?.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    if (name) dirs.add(`${input.slice(0, at)}node_modules/${name}`);
  }
  return [...dirs].sort();
}

/**
 * Parts of Bun that neither wv nor a dependency calls. `aot` finds most unused parts by itself, but OpenTUI's `eval` and
 * dynamic `require` make it keep all of these, 18 MiB of them with the locales. Reaching a removed part ends the
 * process, so the end-to-end tests run against the built executable too (WV_E2E_BIN, .github/workflows). Not here on
 * purpose: `temporal` (TOML dates need it) and `brotli` (web servers may answer with it).
 */
const UNUSED: Bun.Build.TrimFeature[] = [
  "archive",
  "bundler",
  "check",
  "create",
  "cron",
  "csrf",
  "dialogs",
  "fmt",
  "fs-router",
  "html-rewriter",
  "http3",
  "inspector",
  "install",
  "json5",
  "lint",
  "macros",
  "markdown",
  "mmap",
  "password",
  "profiler",
  "redis",
  "repl",
  "s3",
  "shadow-realm",
  "sql",
  "test",
  "upgrade",
  "url-pattern",
  "webview",
  "xml",
  "yaml",
];

let failed = false;
for (const target of targets) {
  const outfile = `dist/wv-${target}`;
  const aot = !values["no-aot"] && target === host;
  // `bun install` fetches only the host's OpenTUI native package (an optional dependency); a cross build needs its own.
  if (!(await Bun.file(`node_modules/@opentui/core-${target}/package.json`).exists())) {
    failed = true;
    console.error(
      `✗ ${outfile}: @opentui/core-${target} isn't installed; run: bun install --cpu='*' --os='*'`,
    );
    continue;
  }
  const started = performance.now();
  const result = await Bun.build({
    entrypoints: ["src/bin/wv.ts", ...WORKERS],
    target: "bun",
    minify: true,
    sourcemap: "linked",
    bytecode: !aot,
    format: "esm",
    plugins: [solidTransformPlugin],
    external: externalsFor(target),
    metafile: true,
    compile: {
      target: `bun-${target}`,
      outfile,
      aot,
      // Without `aot` only Bun's command-line tools can go. Bun formats and compares text as in English whatever the
      // system's language, so the other locales' data is never read.
      trim: aot ? { remove: UNUSED, locales: ["en"] } : true,
      ...(aot ? { functionSource: false } : {}),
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
  await Bun.write(
    `${outfile}.packages.json`,
    `${JSON.stringify(bundledPackages(Object.keys(result.metafile?.inputs ?? {})), null, 2)}\n`,
  );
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
