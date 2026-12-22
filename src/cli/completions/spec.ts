import type { ArgDef, ArgsDef, CommandDef, CommandMeta, SubCommandsDef } from "citty";
import { defaultConfig, getConfigKey } from "../../core/config/load.ts";
import { ConfigSchema } from "../../core/config/schema.ts";
import {
  AccountProviderSchema,
  AccountServiceSchema,
  DownloadFormatSchema,
  DownloadStatusSchema,
  HitKindSchema,
  IssueActionSchema,
  LoginMethodSchema,
  SearchSourceSchema,
} from "../../ipc/schema.ts";
import { KNOWN_BROWSERS } from "../../tools/browsers.ts";
import { TOPIC_ALIASES } from "../commands/events.ts";
import { GLOBAL_FLAGS } from "../output.ts";
import { helpSubCommands } from "../subcommands.ts";
import { SHELLS } from "./shells.ts";

/**
 * One description of the command line that every shell's script is rendered from. Commands, flags and positionals
 * come from the citty tree; values come from the schemas the commands validate against, attached through
 * `ARG_VALUES` because most of them are plain strings to citty.
 */

export interface Choice {
  value: string;
  description: string;
}

/**
 * Where an argument's values come from: a key of `CompletionSpec.values`, or one of
 * `@files`, `@playlists` (asked from a running daemon) and `@config-value` (depends on the key before it).
 */
export type ValueRef = string;

export interface FlagSpec {
  /** With dashes: `--source`. */
  name: string;
  /** With its dash: `-f`. */
  short?: string;
  description: string;
  /** Absent for switches; `""` for free text. */
  values?: ValueRef | undefined;
}

export interface PositionalSpec {
  name: string;
  description: string;
  values?: ValueRef | undefined;
}

export interface CommandSpec {
  /** From the root: `["wv", "playlist", "link"]`. */
  path: string[];
  description: string;
  flags: FlagSpec[];
  positionals: PositionalSpec[];
  subcommands: CommandSpec[];
}

export interface CompletionSpec {
  root: CommandSpec;
  /** Accepted by every command. */
  globals: FlagSpec[];
  values: Record<string, Choice[]>;
  /** `wv config set KEY <value>`: what KEY accepts, for the keys with a fixed set. */
  configValues: Record<string, Choice[]>;
}

const choices = (values: readonly string[], description = ""): Choice[] =>
  values.map((value) => ({ value, description }));

const services = AccountServiceSchema.options;

/** Named value lists; `ARG_VALUES` points at them. */
const VALUES: Record<string, Choice[]> = {
  shell: choices(SHELLS),
  "search-source": choices(SearchSourceSchema.options),
  service: choices(services),
  "hit-kind": choices(HitKindSchema.options),
  format: choices(DownloadFormatSchema.options),
  "download-status": choices(DownloadStatusSchema.options),
  "event-topic": Object.entries(TOPIC_ALIASES).map(([value, topic]) => ({
    value,
    description: topic,
  })),
  "login-method": choices(LoginMethodSchema.options),
  browser: choices(KNOWN_BROWSERS),
  "logout-provider": [
    { value: "spotify", description: "both Spotify providers" },
    ...choices(AccountProviderSchema.options),
  ],
  // parseLinkMode: view takes no service, push needs one.
  "link-mode": [
    ...choices(["view", "mirror"]),
    ...services.flatMap((s) => [
      { value: `mirror:${s}`, description: `mirror, ${s}'s order wins` },
      { value: `push:${s}`, description: `${s} is the source` },
    ]),
  ],
  "issue-action": choices(IssueActionSchema.options),
  "on-off": choices(["on", "off", "toggle"]),
  "repeat-mode": choices(["off", "one", "all", "cycle"]),
  "discord-action": choices(["on", "off", "status", "private"]),
  volume: choices(["up", "down"]),
};

/** Values of arguments, by `"<path> --flag"` or `"<path> <positional>"`; a test checks each still exists. */
export const ARG_VALUES: Record<string, ValueRef> = {
  "wv play --source": "search-source",
  "wv search --source": "search-source",
  "wv search --type": "hit-kind",
  "wv download --source": "search-source",
  "wv download --service": "service",
  "wv download --format": "format",
  "wv download --playlist": "@playlists",
  "wv downloads --status": "download-status",
  "wv playlist <name>": "@playlists",
  "wv playlist --source": "service",
  "wv playlist link <a>": "@playlists",
  "wv playlist link <b>": "@playlists",
  "wv playlist link --mode": "link-mode",
  "wv playlist unlink <name>": "@playlists",
  "wv playlist create --on": "service",
  "wv library liked --source": "service",
  "wv sync --source": "service",
  "wv sync --playlist": "@playlists",
  "wv sync resolve <action>": "issue-action",
  "wv link --service": "service",
  "wv unlink --service": "service",
  "wv login <service>": "service",
  "wv login --method": "login-method",
  "wv login --browser": "browser",
  "wv logout <provider>": "logout-provider",
  "wv mute <state>": "on-off",
  "wv shuffle <state>": "on-off",
  "wv repeat <mode>": "repeat-mode",
  "wv discord <action>": "discord-action",
  "wv events --topics": "event-topic",
  "wv config get <key>": "config-key",
  "wv config set <key>": "config-key",
  "wv config set <value>": "@config-value",
  "wv completions <shell>": "shell",
  "wv volume <level>": "volume",
  "wv --socket": "@files",
};

/** Arguments a command reads by hand (from rawArgs or in src/cli/index.ts), so citty doesn't know them. */
const EXTRA_ARGS: Record<string, { flags?: FlagSpec[]; positionals?: PositionalSpec[] }> = {
  wv: {
    flags: [
      {
        name: "--plain",
        description: "Line-by-line interface for screen readers and simple terminals",
      },
      { name: "--version", short: "-V", description: "Print the version" },
    ],
  },
  "wv daemon": {
    flags: [{ name: "--foreground", description: "Run the daemon in this terminal" }],
  },
  "wv volume": { positionals: [{ name: "level", description: "up, down, N, +N or -N" }] },
};

type Resolvable<T> = T | Promise<T> | (() => T | Promise<T>);

async function resolve<T>(v: Resolvable<T>): Promise<T> {
  return typeof v === "function" ? (v as () => T | Promise<T>)() : v;
}

function flagsOf(name: string, def: ArgDef): FlagSpec[] {
  const description = def.description ?? "";
  const values = def.type === "boolean" ? undefined : "";
  const aliases = "alias" in def && def.alias !== undefined ? [def.alias].flat() : [];
  const short = aliases.find((a) => a.length === 1);
  const flags: FlagSpec[] = [
    { name: `--${name}`, ...(short ? { short: `-${short}` } : {}), description, values },
    ...aliases.filter((a) => a.length > 1).map((a) => ({ name: `--${a}`, description, values })),
  ];
  // citty turns `--no-<name>` into false; only worth offering when the default is on.
  if (def.type === "boolean" && def.default === true)
    flags.push({
      name: `--no-${name}`,
      description: def.negativeDescription ?? `turn off --${name}`,
    });
  return flags;
}

/** Walks citty's tree, resolving the lazy subcommands. Hidden commands stay hidden. */
async function walk(
  cmd: CommandDef<ArgsDef>,
  path: string[],
  values: Record<string, Choice[]>,
): Promise<CommandSpec | null> {
  const meta: CommandMeta = (cmd.meta ? await resolve(cmd.meta) : undefined) ?? {};
  if (meta.hidden) return null;
  const args: ArgsDef = (cmd.args ? await resolve(cmd.args) : undefined) ?? {};
  const spec: CommandSpec = {
    path,
    description: meta.description ?? "",
    flags: [],
    positionals: [],
    subcommands: [],
  };
  for (const [name, def] of Object.entries(args)) {
    if (def.type === "positional")
      spec.positionals.push({ name, description: def.description ?? "" });
    else spec.flags.push(...flagsOf(name, def));
    if (def.type === "enum" && def.options) {
      const key = `${path.join(" ")} --${name}`;
      values[key] = choices(def.options);
      spec.flags.find((f) => f.name === `--${name}`)!.values = key;
    }
  }
  const extra = EXTRA_ARGS[path.join(" ")];
  if (extra) {
    spec.flags.push(...(extra.flags ?? []));
    spec.positionals.push(...(extra.positionals ?? []));
  }
  const subs: SubCommandsDef | undefined = cmd.subCommands
    ? await resolve(cmd.subCommands)
    : helpSubCommands(cmd);
  for (const [name, sub] of Object.entries(subs ?? {})) {
    const child = await walk(await resolve(sub), [...path, name], values);
    if (child) spec.subcommands.push(child);
  }
  return spec;
}

interface SchemaNode {
  type: string;
  entries?: Record<string, SchemaNode>;
  wrapped?: SchemaNode;
  options?: readonly (string | SchemaNode)[];
  item?: SchemaNode;
}

/** The values a config leaf accepts, when it's a fixed set (list keys: one entry at a time). */
function leafValues(node: SchemaNode): string[] {
  switch (node.type) {
    case "optional":
      return leafValues(node.wrapped!);
    case "boolean":
      return ["true", "false"];
    case "picklist":
      return node.options as string[];
    case "array":
      return leafValues(node.item!);
    case "union":
      return [...new Set((node.options as SchemaNode[]).flatMap(leafValues))];
    default:
      return [];
  }
}

function configKeys(node: SchemaNode, prefix: string, out: Map<string, string[]>) {
  const inner = node.type === "optional" ? node.wrapped! : node;
  if (inner.type !== "object") {
    out.set(prefix, leafValues(inner));
    return;
  }
  for (const [k, child] of Object.entries(inner.entries!))
    configKeys(child, prefix ? `${prefix}.${k}` : k, out);
}

function refFor(path: string[], arg: string): ValueRef | undefined {
  return ARG_VALUES[`${path.join(" ")} ${arg}`];
}

function attachValues(cmd: CommandSpec) {
  for (const f of cmd.flags) if (f.values === "") f.values = refFor(cmd.path, f.name) ?? "";
  for (const p of cmd.positionals) p.values ??= refFor(cmd.path, `<${p.name}>`);
  for (const sub of cmd.subcommands) attachValues(sub);
}

export async function buildSpec(root: CommandDef<ArgsDef>): Promise<CompletionSpec> {
  const keys = new Map<string, string[]>();
  configKeys(ConfigSchema as unknown as SchemaNode, "", keys);
  const configValues: Record<string, Choice[]> = {};
  for (const [key, list] of keys) if (list.length > 0) configValues[key] = choices(list);
  const values: Record<string, Choice[]> = {
    ...VALUES,
    "config-key": [...keys.keys()].map((value) => ({
      value,
      description: `default: ${JSON.stringify(getConfigKey(defaultConfig, value))}`,
    })),
  };
  const tree = (await walk(root, ["wv"], values))!;
  attachValues(tree);

  const globals: FlagSpec[] = GLOBAL_FLAGS.map((g) => {
    let ref: ValueRef | undefined;
    if (g.values) {
      ref = `global --${g.name}`;
      values[ref] = choices(g.values);
    } else if (g.value) ref = refFor(["wv"], `--${g.name}`) ?? "";
    return {
      name: `--${g.name}`,
      ...(g.short ? { short: `-${g.short}` } : {}),
      description: g.description,
      values: ref,
    };
  });
  globals.push({ name: "--help", short: "-h", description: "Show help" });
  return { root: tree, globals, values, configValues };
}

/** Every command, depth first, root included. */
export function commands(spec: CompletionSpec): CommandSpec[] {
  const out: CommandSpec[] = [];
  const visit = (c: CommandSpec) => {
    out.push(c);
    c.subcommands.forEach(visit);
  };
  visit(spec.root);
  return out;
}
