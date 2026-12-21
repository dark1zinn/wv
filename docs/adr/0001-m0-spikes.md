# 0001: M0 spikes (compile, workers, OpenTUI placeholders)

Date: 2026-12-21 · Bun 1.5.0 · `@opentui/core` / `@opentui/solid` 0.9.19 · `solid-js` 1.9.21

## S0.1: `bun compile` with OpenTUI, a Worker and `bun:sqlite`

Result: **pass**, with both `--compile` (bytecode) and `--compile --aot`.

- `new Worker(new URL("./worker.ts", import.meta.url))` works from the compiled binary when the worker file is
  listed as an extra entrypoint of the build. No hidden `wv __worker <name>` entrypoint is needed.
- `bun:sqlite` FTS5 with `unicode61 remove_diacritics 2` works in the binary (SQLite 3.54.1, statically linked).
  `contentless_delete=1` is available, so the contentless `tracks_fts` table supports deletes.
- OpenTUI's native library resolves through `await import("@opentui/core-<platform>")`. The bundler tries to
  resolve every platform branch, so the build must mark the _other_ platforms' packages as `external`
  (`@opentui/core-{darwin-*,linux-*-musl,win32-*}` when building `linux-x64`). The host package's `.so` is embedded
  through its `with { type: "file" }` import and loads from `$bunfs`.
- The Solid JSX transform needs `@opentui/solid/bun-plugin` in `Bun.build({ plugins })`; the `bunfig.toml` preload
  only applies to `bun run`.
- Compiled binaries autoload `bunfig.toml` from the working directory by default and then fail on the preload line.
  Builds set `compile.autoloadBunfig = false` and `compile.autoloadDotenv = false`.
- AOT prints two warnings from OpenTUI internals (a Worker built from a blob URL, and the non-constant native-lib
  import). Both still run; the blob worker runs interpreted.
- `compile.aot` can't cross-compile. `scripts/build.ts` uses AOT for the host target and bytecode for the others.
  Bytecode builds need `format: "esm"` because the entrypoint uses top-level await.

## S0.2: Unicode placeholders through OpenTUI

Result: **pass**.

- `U+10EEEE` + two combining diacritics renders as one cell (`width` 1) with the 24-bit fg colour preserved
  (checked with `testRender().captureSpans()`).
- In a real PTY, OpenTUI writes each placeholder grapheme intact (`f4 8e bb ae cc 85 cc 8d`) and then repositions the
  cursor explicitly (`CSI 1;3H`), so a terminal that disagrees about the width can't shift the rest of the row.

## Notes for packaging

- A binary built with Nix's Bun inherits the Nix ELF interpreter (`/nix/store/…/ld-linux-x86-64.so.2`).
  Release binaries must be built with an upstream Bun (or patched with `patchelf --set-interpreter`).
  Cross-compiled targets download the upstream runtime and are unaffected.
- Binary size is ~140–160 MiB, dominated by the Bun runtime.
