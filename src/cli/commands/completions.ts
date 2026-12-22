import { defineCommand } from "citty";
import { connect, type RpcClient } from "../../ipc/client.ts";
import { SHELLS, type Shell } from "../completions/shells.ts";
import type { CliContext } from "../context.ts";
import { CliError, Exit } from "../exit.ts";

/** `wv completions <shell>` (PLAN §16). The scripts carry the whole command tree and never run wv at start-up. */

export const COMPLETIONS_HELP = `
Install:
  bash  wv completions bash > ~/.local/share/bash-completion/completions/wv
  zsh   wv completions zsh > ~/.zfunc/_wv
        and in ~/.zshrc, before compinit: fpath=(~/.zfunc $fpath)
  fish  wv completions fish > ~/.config/fish/completions/wv.fish
  nu    wv completions nu | save -f ~/.config/nushell/wv-completions.nu
        and in config.nu: use ~/.config/nushell/wv-completions.nu *

Playlist names complete while the daemon runs. Run it again after updating wv.`;

const isShell = (s: string | undefined): s is Shell => SHELLS.includes(s as Shell);

/**
 * `wv completions --playlists`: the names the scripts offer for playlist arguments, one per line. Asked on every Tab,
 * so it only talks to a daemon that already runs and prints nothing on any failure rather than noise mid-line.
 */
async function printPlaylistNames(ctx: CliContext) {
  let client: RpcClient;
  try {
    client = await connect({
      socket: ctx.globals.socket ?? ctx.paths.socket,
      client: "cli",
      timeoutMs: 500,
    });
  } catch {
    return;
  }
  try {
    const { playlists, groups } = await client.call("playlists.list", {});
    const names = new Set([...groups, ...playlists].map((p) => p.name.replace(/\s+/g, " ")));
    for (const name of names) ctx.out.print(name);
  } catch {
    // Nothing to offer.
  } finally {
    client.close();
  }
}

export function completions(ctx: CliContext) {
  return defineCommand({
    meta: {
      name: "completions",
      description: "Print the completion script for bash, zsh, fish or nu",
    },
    args: { shell: { type: "positional", required: false, description: "bash, zsh, fish or nu" } },
    async run({ args, rawArgs }) {
      if (rawArgs.includes("--playlists")) return printPlaylistNames(ctx);
      if (!isShell(args.shell))
        throw new CliError(
          args.shell
            ? `unknown shell ${args.shell}; expected ${SHELLS.join(", ")}`
            : `usage: wv completions <${SHELLS.join("|")}>`,
          Exit.usage,
        );
      // Lazy: building the tree loads every command; the --playlists path above runs on each Tab.
      const [{ rootCommand }, { completionScript }] = await Promise.all([
        import("../index.ts"),
        import("../completions/index.ts"),
      ]);
      ctx.out.print(await completionScript(args.shell, rootCommand(ctx)));
    },
  });
}
