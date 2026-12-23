import { defineCommand } from "citty";
import { formatClock } from "../../core/time.ts";
import type { QueueView } from "../../ipc/protocol.ts";
import { positional } from "../args.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { hitTarget, resolveQuery } from "../resolve.ts";

/** `wv queue [list|add Q|rm IDX…|mv FROM TO|clear|undo|redo]`. Indices are 1-based, as `wv queue` prints them. */

function show(ctx: CliContext, view: QueueView) {
  if (ctx.out.json) return ctx.out.data({ ...view });
  if (view.items.length === 0) return ctx.out.print("queue empty");
  const width = String(view.items.length).length;
  for (const { index, track } of view.items) {
    const mark = index === view.index ? ctx.out.style("bold", ">") : " ";
    const n = String(index + 1).padStart(width);
    const line = `${mark} ${n}  ${track.title} — ${track.artists.join(", ")}  ${ctx.out.style("dim", formatClock(track.durationMs))}`;
    ctx.out.print(index === view.index ? ctx.out.style("bold", line) : line);
  }
}

function position(arg: string | undefined, length: number, what: string): number {
  const n = Number(arg);
  if (!Number.isInteger(n) || n < 1 || n > Math.max(length, 1)) {
    throw new CliError(`${what} must be a queue position between 1 and ${length}`, Exit.usage);
  }
  return n - 1;
}

export default (ctx: CliContext) => {
  const list = defineCommand({
    meta: { name: "list", description: "Show the queue" },
    run: () => withDaemon(ctx, async (c) => show(ctx, await c.call("queue.list", {}))),
  });
  return defineCommand({
    meta: { name: "queue", description: "Show or edit the play queue" },
    default: "list",
    subCommands: {
      list,
      add: defineCommand({
        meta: { name: "add", description: "Add a track/album/artist (end, or --next)" },
        args: {
          query: positional({ many: true, required: true }),
          next: { type: "boolean", description: "insert after the current track" },
        },
        run: ({ args }) =>
          withDaemon(ctx, async (c) => {
            const hit = await resolveQuery(ctx, c, args._.join(" "));
            const view = await c.call("queue.add", {
              target: hitTarget(hit),
              position: args.next ? "next" : "end",
            });
            if (ctx.out.json) return ctx.out.data({ ...view });
            ctx.out.info(`Queued ${hit.label}`);
          }),
      }),
      rm: defineCommand({
        meta: { name: "rm", description: "Remove items by position" },
        args: { index: positional({ many: true, required: true }) },
        run: ({ args }) =>
          withDaemon(ctx, async (c) => {
            const { items } = await c.call("queue.list", {});
            const indices = args._.map((a) => position(a, items.length, "IDX"));
            show(ctx, await c.call("queue.remove", { indices }));
          }),
      }),
      mv: defineCommand({
        meta: { name: "mv", description: "Move an item: mv FROM TO" },
        args: {
          from: { type: "positional", required: true },
          to: { type: "positional", required: true },
        },
        run: ({ args }) =>
          withDaemon(ctx, async (c) => {
            const { items } = await c.call("queue.list", {});
            const from = position(args.from, items.length, "FROM");
            const to = position(args.to, items.length, "TO");
            show(ctx, await c.call("queue.move", { from, to }));
          }),
      }),
      clear: defineCommand({
        meta: { name: "clear", description: "Empty the queue and stop" },
        run: () => withDaemon(ctx, async (c) => show(ctx, await c.call("queue.clear", {}))),
      }),
      undo: defineCommand({
        meta: { name: "undo", description: "Undo the last queue edit" },
        run: () => withDaemon(ctx, async (c) => show(ctx, await c.call("queue.undo", {}))),
      }),
      redo: defineCommand({
        meta: { name: "redo", description: "Redo the last undone queue edit" },
        run: () => withDaemon(ctx, async (c) => show(ctx, await c.call("queue.redo", {}))),
      }),
    },
  });
};
