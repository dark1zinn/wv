import type { Config } from "../core/config/schema.ts";
import type { Paths } from "../core/paths.ts";
import type { Globals, Out } from "./output.ts";

/** Everything a command needs from the process; commands never read globals directly. */
export interface CliContext {
  globals: Globals;
  out: Out;
  paths: Paths;
  env: Record<string, string | undefined>;
  /** config.toml, loaded on first use. Falls back to defaults when invalid (`wv config validate` reports it). */
  config(): Promise<Config>;
}
