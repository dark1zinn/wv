import { defineCommand } from "citty";
import * as v from "valibot";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import { type UiMode, UiModeSchema } from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { connectIfRunning, rpcToCliError } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { setKey } from "./config.ts";

const NAMES: Record<UiMode, string> = { classic: "Classic", zen: "Zen" };

/** Switch the layout of the open TUIs; false when none is open (or the daemon is too old to pass it on). */
async function switchOpen(ctx: CliContext, mode: UiMode): Promise<boolean> {
  const client = await connectIfRunning(ctx);
  if (!client) return false;
  try {
    return (await client.call("ui.mode", { mode })).open;
  } catch (e) {
    if (e instanceof RpcError && e.code === RpcCode.METHOD_NOT_FOUND) return false;
    throw e instanceof RpcError ? rpcToCliError(e) : e;
  } finally {
    client.close();
  }
}

/** `wv ui zen|classic`: switches an open TUI for its session (like its `Z` key), else sets what it opens in. */
export function ui(ctx: CliContext) {
  return defineCommand({
    meta: {
      name: "ui",
      description: "Switch the full-screen interface between its Classic and Zen layouts",
    },
    args: { mode: { type: "positional", required: true, description: "classic or zen" } },
    async run({ args }) {
      if (!v.is(UiModeSchema, args.mode))
        throw new CliError(
          `unknown layout ${JSON.stringify(args.mode)}; expected ${UiModeSchema.options.join(" or ")}`,
          Exit.usage,
        );
      const { mode } = args;
      const open = await switchOpen(ctx, mode);
      if (!open) await setKey(ctx, "ui.mode", mode);
      if (ctx.out.json) ctx.out.data({ mode, saved: !open });
      else
        ctx.out.info(
          open
            ? `switched to the ${NAMES[mode]} layout`
            : `wv opens in the ${NAMES[mode]} layout from now on`,
        );
    },
  });
}
