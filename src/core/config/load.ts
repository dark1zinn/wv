import * as v from "valibot";
import { type Config, ConfigSchema } from "./schema.ts";

export interface ConfigIssue {
  /** Dotted key, e.g. `playback.volume_step`. Empty for file-level problems. */
  key: string;
  message: string;
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly issues: ConfigIssue[],
  ) {
    super(
      `invalid config ${file}:\n${issues.map((i) => `  ${i.key || "(file)"}: ${i.message}`).join("\n")}`,
    );
    this.name = "ConfigError";
  }
}

export interface LoadedConfig {
  config: Config;
  file: string;
  exists: boolean;
  /** Non-fatal problems, currently unknown keys. */
  warnings: ConfigIssue[];
}

export const defaultConfig: Config = v.parse(ConfigSchema, {});

/** Parse and validate TOML text. Throws ConfigError on syntax or schema errors. */
export function parseConfig(text: string, file: string): Omit<LoadedConfig, "exists"> {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (e) {
    throw new ConfigError(file, [{ key: "", message: (e as Error).message }]);
  }
  const result = v.safeParse(ConfigSchema, raw);
  if (!result.success) {
    throw new ConfigError(
      file,
      result.issues.map((i) => ({ key: v.getDotPath(i) ?? "", message: i.message })),
    );
  }
  return { config: result.output, file, warnings: unknownKeys(raw, ConfigSchema, "") };
}

export async function loadConfig(file: string): Promise<LoadedConfig> {
  const f = Bun.file(file);
  // A fresh object: the daemon applies `config.set` changes to its config in place (src/daemon/config.ts).
  if (!(await f.exists()))
    return { config: v.parse(ConfigSchema, {}), file, exists: false, warnings: [] };
  return { ...parseConfig(await f.text(), file), exists: true };
}

type AnySchema = v.GenericSchema & {
  type: string;
  entries?: Record<string, AnySchema>;
  wrapped?: AnySchema;
};

/** valibot's `object` silently strips unknown keys; walk the raw input to report them as warnings. */
function unknownKeys(raw: unknown, schema: AnySchema, prefix: string): ConfigIssue[] {
  let s = schema;
  while (s.type === "optional" && s.wrapped) s = s.wrapped;
  if (
    s.type !== "object" ||
    !s.entries ||
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw)
  ) {
    return [];
  }
  const out: ConfigIssue[] = [];
  for (const [k, val] of Object.entries(raw)) {
    const key = prefix ? `${prefix}.${k}` : k;
    const child = s.entries[k];
    if (child) out.push(...unknownKeys(val, child, key));
    else out.push({ key, message: "unknown key (ignored)" });
  }
  return out;
}

/** Read a dotted key (`playback.volume_step`) from a config. Returns undefined for unknown keys. */
export function getConfigKey(config: Config, key: string): unknown {
  let cur: unknown = config;
  for (const part of key.split(".")) {
    if (typeof cur !== "object" || cur === null || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
