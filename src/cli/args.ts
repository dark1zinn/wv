import type { ArgsDef, CommandDef, PositionalArgDef } from "citty";
import { firstPositional, helpSubCommands } from "./subcommands.ts";

/**
 * Which command the user typed, and whether everything they typed means something to it. citty ignores options and words
 * it doesn't know, so `wv sync --dry-rnu` would sync for real.
 */

type AnyCommand = CommandDef<ArgsDef>;

interface WordArg extends PositionalArgDef {
  /** Takes any number of words: a query without quotes, or a list. */
  many?: boolean;
  /** Takes `-10`, which looks like an option. */
  signed?: boolean;
}

/** A positional argument with what `argsProblem` needs to know on top of citty's definition. */
export const positional = <const T extends Omit<WordArg, "type">>(def: T) =>
  ({ ...def, type: "positional" }) as const;

/** Options read before citty runs, or only by the completion scripts: accepted, but not on the help page. */
const UNLISTED: Record<string, readonly string[]> = {
  wv: ["plain", "bench", "version"],
  "wv completions": ["playlists"],
};

export async function resolveValue<T>(v: T | Promise<T> | (() => T | Promise<T>)): Promise<T> {
  return typeof v === "function" ? (v as () => T | Promise<T>)() : v;
}

const subCommandsOf = async (cmd: AnyCommand) =>
  cmd.subCommands ? await resolveValue(cmd.subCommands) : helpSubCommands(cmd);

export interface FoundCommand {
  cmd: AnyCommand;
  /** What to type for it: `["wv", "config", "get"]`. */
  path: string[];
  /** What follows its name. */
  args: string[];
  /** An option typed before a subcommand's name; no command would read it. */
  misplaced?: { option: string; before: string };
}

/** The deepest command `argv` names, through citty's and hand-dispatched subcommands. */
export async function findCommand(root: AnyCommand, argv: string[]): Promise<FoundCommand> {
  const found: FoundCommand = { cmd: root, path: ["wv"], args: argv };
  for (;;) {
    const i = firstPositional(found.args, (await resolveValue(found.cmd.args)) ?? {});
    if (i < 0) return found;
    const name = found.args[i]!;
    const next = (await subCommandsOf(found.cmd))?.[name];
    if (!next) return found;
    if (i > 0) found.misplaced ??= { option: found.args[0]!, before: name };
    found.cmd = await resolveValue(next);
    found.path.push(name);
    found.args = found.args.slice(i + 1);
  }
}

/** What's wrong with the arguments of a command, or undefined. Missing ones are left to citty. */
export async function argsProblem(found: FoundCommand): Promise<string | undefined> {
  if (found.misplaced)
    return `Option ${found.misplaced.option} can't come before ${found.misplaced.before}`;
  const words: WordArg[] = [];
  /** Option name or alias → whether it takes a value. */
  const options = new Map<string, boolean>();
  for (const [name, def] of Object.entries((await resolveValue(found.cmd.args)) ?? {})) {
    if (def.type === "positional") {
      words.push(def);
      continue;
    }
    const alias = "alias" in def ? (def.alias ?? []) : [];
    for (const n of [name, ...[alias].flat()]) options.set(n, def.type !== "boolean");
  }
  for (const name of UNLISTED[found.path.join(" ")] ?? []) options.set(name, false);

  let room = words.some((w) => w.many) ? Infinity : words.length;
  const signed = words.some((w) => w.signed);
  let onlyWords = false;
  for (let i = 0; i < found.args.length; i++) {
    const arg = found.args[i]!;
    if (!onlyWords && arg === "--") {
      onlyWords = true;
      continue;
    }
    if (onlyWords || !arg.startsWith("-") || arg === "-" || (signed && /^-\d/.test(arg))) {
      if (--room >= 0) continue;
      return words.length === 0 && (await subCommandsOf(found.cmd))
        ? `Unknown command ${arg}`
        : `Unexpected argument ${arg}`;
    }
    const option = arg.split("=", 1)[0]!;
    if (option.startsWith("--")) {
      const name = option.slice(2);
      const takesValue = options.get(name);
      if (takesValue === undefined) {
        // `--no-open` turns `--open` off.
        if (name.startsWith("no-") && options.get(name.slice(3)) === false) continue;
        return `Unknown option ${option}`;
      }
      if (takesValue && option === arg) i++;
    } else if (![...option.slice(1)].every((c) => options.get(c) === false)) {
      const asText = words.length > 0 ? " (if it isn't an option, put -- before it)" : "";
      return `Unknown option ${option}${asText}`;
    }
  }
  return undefined;
}
