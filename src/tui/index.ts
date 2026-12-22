import { isCompiled } from "../core/self.ts";
import type { RunTuiOptions } from "./main.tsx";

export type { RunTuiOptions } from "./main.tsx";
export { runTuiBench, type TuiBenchOptions, type TuiBenchResult } from "./bench.ts";

/**
 * Load and run the TUI (`wv` without a subcommand). From source, Solid's JSX transform is registered here rather than
 * through a bunfig `preload`: the transform loads Babel, which would add ~160 ms to every CLI command. Compiled builds
 * transform JSX at build time (scripts/build.ts) and mark the plugin module external, so it is never imported there.
 */
export async function runTui(opts: RunTuiOptions): Promise<number> {
  if (!isCompiled()) (await import("@opentui/solid/bun-plugin")).ensureSolidTransformPlugin();
  const main = await import("./main.tsx");
  return main.runTui(opts);
}
