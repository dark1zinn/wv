import { type ArgsDef, type CommandDef, runCommand, type SubCommandsDef } from "citty";

/**
 * Subcommands of a command that also runs on its own (`wv playlist NAME`, `wv sync`). citty rejects a positional that
 * isn't a subcommand ("Unknown command Chill") and runs the parent's `run` after a subcommand's, so these dispatch by
 * hand: the first positional picks the subcommand, anything else goes to the parent. `wv <cmd> <sub> --help` finds
 * them through `helpSubCommands`.
 */

const registry = new WeakMap<object, SubCommandsDef>();

export function helpSubCommands(cmd: object): SubCommandsDef | undefined {
  return registry.get(cmd);
}

/** Index of the first positional in `rawArgs` (flags and the values of string flags skipped). */
export function firstPositional(rawArgs: string[], args: ArgsDef): number {
  const valueFlags = new Set(
    Object.entries(args)
      .filter(([, d]) => d.type === "string" || d.type === "enum")
      .map(([k]) => k),
  );
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (a === "--") return -1;
    if (a.startsWith("-")) {
      if (!a.includes("=") && valueFlags.has(a.replace(/^-{1,2}/, ""))) i++;
      continue;
    }
    return i;
  }
  return -1;
}

export function withSubCommands<T extends ArgsDef>(
  cmd: CommandDef<T>,
  subs: SubCommandsDef,
): CommandDef<T> {
  const run = cmd.run;
  const wrapped: CommandDef<T> = {
    ...cmd,
    run: async (context) => {
      const i = firstPositional(context.rawArgs, (cmd.args ?? {}) as ArgsDef);
      const sub = i >= 0 ? subs[context.rawArgs[i]!] : undefined;
      if (sub)
        return runCommand(typeof sub === "function" ? await sub() : await sub, {
          rawArgs: context.rawArgs.slice(i + 1),
        });
      return run?.(context);
    },
  };
  registry.set(wrapped, subs);
  return wrapped;
}
