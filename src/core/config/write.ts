import { chmod, mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import * as v from "valibot";
import { setTomlValue, type TomlValue } from "./edit.ts";
import { ConfigError, defaultConfig, getConfigKey, parseConfig } from "./load.ts";
import { type Config, ConfigSchema } from "./schema.ts";

/** Written when `wv config edit` or `wv config set` creates config.toml. */
export const NEW_CONFIG = `# wv configuration. Every key is optional; see \`wv config get <key>\` for current values.
# \`wv config set <key> <value>\` and the TUI's Settings view edit this file in place, keeping comments.
`;

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** Throw a ConfigError unless `key` names a settable (leaf) key of the schema. */
function requireLeaf(file: string, key: string): void {
  const def = getConfigKey(defaultConfig, key);
  if (def === undefined) throw new ConfigError(file, [{ key, message: "unknown config key" }]);
  if (typeof def === "object" && def !== null && !Array.isArray(def))
    throw new ConfigError(file, [{ key, message: "is a table; set one of its keys" }]);
}

/** Schema issues for `value` at `key`, checked on its own (the rest of the config at defaults). */
function issuesFor(key: string, value: unknown): v.BaseIssue<unknown>[] {
  const input: Record<string, unknown> = {};
  const parts = key.split(".");
  let cur = input;
  for (const p of parts.slice(0, -1)) {
    const next: Record<string, unknown> = {};
    cur[p] = next;
    cur = next;
  }
  cur[parts.at(-1) as string] = value;
  const r = v.safeParse(ConfigSchema, input);
  return r.success ? [] : r.issues;
}

/**
 * Interpret command-line text as a value for `key`: `true`/`false`, numbers, comma-separated lists (for list keys,
 * or when nothing else fits, e.g. `likes.write_to spotify,ytmusic`), else the text itself. The first reading the
 * schema accepts wins; if none does, the most likely one is returned so validation reports the schema's message.
 */
export function parseConfigValue(key: string, raw: string): TomlValue {
  const def = getConfigKey(defaultConfig, key);
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => (NUMBER.test(s) ? Number(s) : s));
  const scalar =
    raw === "true" ? true : raw === "false" ? false : NUMBER.test(raw) ? Number(raw) : raw;
  const candidates: TomlValue[] = Array.isArray(def) ? [list, scalar, raw] : [scalar, raw, list];
  return candidates.find((c) => issuesFor(key, c).length === 0) ?? (candidates[0] as TomlValue);
}

function isTomlValue(value: unknown): value is TomlValue {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every(isTomlValue))
  );
}

/** Replace `file` atomically (temp file + rename in the same directory), keeping its mode and a symlink to it. */
async function writeAtomic(file: string, text: string): Promise<void> {
  let target = file;
  // New files may later hold tokens (integrations.listenbrainz_token): private by default.
  let mode = 0o600;
  try {
    target = await realpath(file);
    mode = (await stat(target)).mode & 0o7777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    await mkdir(dirname(file), { recursive: true });
  }
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`);
  try {
    await writeFile(tmp, text, { mode });
    // writeFile applies the mode only on creation, and the umask may have narrowed it.
    await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export interface ConfigWrite {
  /** The whole config as parsed from the written file (defaults filled in). */
  config: Config;
  /** The value now in effect for the key, as the schema parsed it. */
  value: unknown;
}

/**
 * Set one dotted key in config.toml in place (comments and layout kept; the file is created with a header when
 * missing). Strings are interpreted like command-line text (`parseConfigValue`). The whole updated file is
 * validated before anything is written. Throws ConfigError for unknown keys, invalid values and a config.toml that
 * can't be edited.
 */
export async function writeConfigValue(
  file: string,
  key: string,
  value: unknown,
): Promise<ConfigWrite> {
  requireLeaf(file, key);
  // A string the schema accepts as-is stays a string; parseConfigValue tries it before any list reading.
  const typed = typeof value === "string" ? parseConfigValue(key, value) : value;
  if (!isTomlValue(typed))
    throw new ConfigError(file, [
      { key, message: "expected a string, number, boolean or list of them" },
    ]);
  const issues = issuesFor(key, typed);
  if (issues.length > 0)
    throw new ConfigError(
      file,
      issues.map((i) => ({ key: v.getDotPath(i) ?? key, message: i.message })),
    );
  const f = Bun.file(file);
  const before = (await f.exists()) ? await f.text() : NEW_CONFIG;
  let after: string;
  try {
    after = setTomlValue(before, key, typed);
  } catch (e) {
    throw new ConfigError(file, [{ key, message: (e as Error).message }]);
  }
  const { config } = parseConfig(after, file);
  await writeAtomic(file, after);
  return { config, value: getConfigKey(config, key) };
}
