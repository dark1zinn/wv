import { defineCommand } from "citty";
import type { DiscordView } from "../../ipc/protocol.ts";
import type { Params } from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";

/** `wv discord [on|off|status|private [on|off]]` (PLAN §16, §19). */

const USAGE = "usage: wv discord [on|off|status|private [on|off]]";

/** What to ask the daemon: the status, a change, or flipping private mode (which needs the status first). */
export type DiscordRequest =
  { kind: "status" } | { kind: "set"; params: Params<"discord.set"> } | { kind: "toggle-private" };

export function parseDiscordArgs(args: readonly string[]): DiscordRequest {
  const [action, value, ...extra] = args;
  if (extra.length === 0) {
    if (action === undefined || (action === "status" && value === undefined))
      return { kind: "status" };
    if ((action === "on" || action === "off") && value === undefined)
      return { kind: "set", params: { enabled: action === "on" } };
    if (action === "private") {
      if (value === undefined) return { kind: "toggle-private" };
      if (value === "on" || value === "off")
        return { kind: "set", params: { private: value === "on" } };
    }
  }
  throw new CliError(USAGE, Exit.usage);
}

export function describeDiscord(v: DiscordView): string {
  switch (v.state) {
    case "off":
      return "Discord presence: off";
    case "private":
      return "Discord presence: private (hidden until `wv discord private off`)";
    case "searching":
      return "Discord presence: on, waiting for Discord to start";
    case "connected":
      return v.activity
        ? `Discord presence: showing ${v.activity.details}${v.activity.state ? ` - ${v.activity.state}` : ""}`
        : "Discord presence: on, nothing playing to show";
  }
}

export function discord(ctx: CliContext) {
  return defineCommand({
    meta: {
      name: "discord",
      description:
        "Discord presence: on, off, status (default), private (toggle) or private on|off",
    },
    args: {
      action: { type: "positional", required: false, description: "on, off, status or private" },
      value: { type: "positional", required: false, description: "with private: on or off" },
    },
    run: ({ args }) => {
      const req = parseDiscordArgs(args._);
      return withDaemon(ctx, async (client) => {
        let view: DiscordView;
        if (req.kind === "status") view = await client.call("discord.status", {});
        else if (req.kind === "set") view = await client.call("discord.set", req.params);
        else {
          const now = await client.call("discord.status", {});
          view = await client.call("discord.set", { private: !now.private });
        }
        if (ctx.out.json) ctx.out.data({ ...view });
        else if (req.kind === "status" || !ctx.globals.quiet) ctx.out.print(describeDiscord(view));
      });
    },
  });
}
