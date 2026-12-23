import { defineCommand } from "citty";
import { parseClock } from "../../core/time.ts";
import type { PlayerSnapshot } from "../../ipc/protocol.ts";
import type { HitKind, Params } from "../../ipc/schema.ts";
import { positional } from "../args.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { formatTemplate, statusLines } from "../format.ts";
import { hitTarget, parseSource, resolveQuery } from "../resolve.ts";

export async function show(ctx: CliContext, s: PlayerSnapshot) {
  if (ctx.out.json) return ctx.out.data({ ...s });
  if (ctx.globals.quiet) return;
  const icons = (await ctx.config()).ui.icons;
  for (const line of statusLines(s, ctx.out, icons)) ctx.out.print(line);
}

function clockArg(text: string, flag: string): number {
  const ms = parseClock(text);
  if (ms === null)
    throw new CliError(`${flag} expects a time like 83, 1:23 or 1:02:03`, Exit.usage);
  return ms;
}

export const play = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "play",
      description:
        "Play a track, album or artist from the library or YouTube Music (no query: resume)",
    },
    args: {
      query: positional({ many: true, required: false, description: "what to play" }),
      track: { type: "boolean", description: "only match tracks" },
      album: { type: "boolean", description: "only match albums" },
      artist: { type: "boolean", description: "only match artists" },
      source: { type: "string", description: "only search here: local or ytmusic" },
      next: {
        type: "boolean",
        description: "queue after the current track instead of playing now",
      },
      queue: { type: "boolean", description: "add to the end of the queue instead of playing now" },
      shuffle: { type: "boolean", description: "shuffle the queue" },
      at: { type: "string", description: "start position, e.g. 1:23" },
    },
    async run({ args }) {
      const query = args._.join(" ").trim();
      const kinds: HitKind[] = [];
      if (args.track) kinds.push("track");
      if (args.album) kinds.push("album");
      if (args.artist) kinds.push("artist");
      if (args.next && args.queue) throw new CliError("use either --next or --queue", Exit.usage);
      const atMs = args.at !== undefined ? clockArg(args.at, "--at") : undefined;
      const source = parseSource(args.source);

      await withDaemon(ctx, async (client) => {
        if (!query) {
          if (args.next || args.queue)
            throw new CliError("--next/--queue need a query", Exit.usage);
          return show(
            ctx,
            await client.call("player.play", {
              ...(args.shuffle ? { shuffle: true } : {}),
              ...(atMs !== undefined ? { atMs } : {}),
            }),
          );
        }
        const hit = await resolveQuery(
          ctx,
          client,
          query,
          kinds.length > 0 ? kinds : undefined,
          source,
        );
        const target = hitTarget(hit);
        if (args.next || args.queue) {
          const view = await client.call("queue.add", {
            target,
            position: args.next ? "next" : "end",
          });
          if (ctx.out.json) return ctx.out.data({ ...view });
          return ctx.out.info(
            `Queued ${hit.label} (${args.next ? "next" : "at the end"}; ${view.items.length} in queue)`,
          );
        }
        const params: Params<"player.play"> = { target };
        if (args.shuffle) params.shuffle = true;
        if (atMs !== undefined) params.atMs = atMs;
        return show(ctx, await client.call("player.play", params));
      });
    },
  });

const SIMPLE = {
  pause: { method: "player.pause", description: "Pause playback" },
  resume: { method: "player.play", description: "Resume playback" },
  toggle: { method: "player.toggle", description: "Toggle play/pause" },
  stop: { method: "player.stop", description: "Stop playback (the queue is kept)" },
  next: { method: "player.next", description: "Skip to the next track" },
  prev: {
    method: "player.prev",
    description: "Previous track (restarts the current one past 3 s)",
  },
} as const;

export const simple = (ctx: CliContext, name: keyof typeof SIMPLE) =>
  defineCommand({
    meta: { name, description: SIMPLE[name].description },
    run: () =>
      withDaemon(ctx, async (client) => show(ctx, await client.call(SIMPLE[name].method, {}))),
  });

/** `+10`/`-10` (seconds), `1:23` or `83` (absolute), `50%`. */
export function parseSeek(arg: string): Params<"player.seek"> | null {
  const pct = /^(\d+(?:\.\d+)?)%$/.exec(arg);
  if (pct) {
    const f = Number(pct[1]) / 100;
    return f <= 1 ? { fraction: f } : null;
  }
  const rel = /^([+-])(.+)$/.exec(arg);
  if (rel) {
    const ms = parseClock(rel[2]!);
    return ms === null ? null : { deltaMs: rel[1] === "-" ? -ms : ms };
  }
  const ms = parseClock(arg);
  return ms === null ? null : { ms };
}

export const seek = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "seek", description: "Seek: +10 / -10 (seconds), 1:23, 50%" },
    args: {
      // Not `required`: citty takes "-10" for a flag and would call the position missing.
      position: positional({
        signed: true,
        required: false,
        description: "+10 or -10 (seconds), 1:23, or 50%",
      }),
    },
    // Read the raw argument: "-10" would otherwise be parsed as a flag.
    async run({ rawArgs }) {
      const arg = rawArgs[0];
      const params = arg === undefined ? null : parseSeek(arg);
      if (!params) throw new CliError("usage: wv seek <+10|-10|1:23|50%>", Exit.usage);
      await withDaemon(ctx, async (client) => show(ctx, await client.call("player.seek", params)));
    },
  });

export function parseVolume(arg: string, step: number): Params<"player.volume"> | null {
  if (arg === "up") return { delta: step };
  if (arg === "down") return { delta: -step };
  const m = /^([+-]?)(\d{1,3})%?$/.exec(arg);
  if (!m) return null;
  const n = Number(m[2]);
  if (m[1] === "+") return { delta: Math.min(n, 100) };
  if (m[1] === "-") return { delta: -Math.min(n, 100) };
  return n <= 100 ? { value: n } : null;
}

export const volume = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "volume", description: "Volume: up, down, N, +N, -N (no argument: show it)" },
    args: {
      level: positional({
        signed: true,
        required: false,
        description: "up, down, N, +N or -N",
      }),
    },
    async run({ rawArgs }) {
      const arg = rawArgs[0];
      await withDaemon(ctx, async (client) => {
        if (arg === undefined) {
          const s = await client.call("player.state", {});
          return ctx.out.json
            ? ctx.out.data({ volume: s.volume, muted: s.muted })
            : ctx.out.print(`${s.volume}%${s.muted ? " (muted)" : ""}`);
        }
        const params = parseVolume(arg, (await ctx.config()).playback.volume_step);
        if (!params) throw new CliError("usage: wv volume <up|down|N|+N|-N>", Exit.usage);
        const s = await client.call("player.volume", params);
        return ctx.out.json
          ? ctx.out.data({ ...s })
          : ctx.globals.quiet
            ? undefined
            : ctx.out.print(`${s.volume}%${s.muted ? " (muted)" : ""}`);
      });
    },
  });

function onOff(arg: string | undefined, name: string): boolean | undefined {
  if (arg === undefined || arg === "toggle") return undefined;
  if (arg === "on") return true;
  if (arg === "off") return false;
  throw new CliError(`usage: wv ${name} [on|off|toggle]`, Exit.usage);
}

export const mute = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "mute", description: "Mute: on, off (no argument: toggle)" },
    args: { state: { type: "positional", required: false } },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        const on = onOff(args.state, "mute");
        return show(ctx, await client.call("player.mute", on === undefined ? {} : { on }));
      }),
  });

export const shuffle = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "shuffle", description: "Shuffle: on, off, toggle (default)" },
    args: { state: { type: "positional", required: false } },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        const on = onOff(args.state, "shuffle");
        return show(ctx, await client.call("player.shuffle", on === undefined ? {} : { on }));
      }),
  });

export const repeat = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "repeat", description: "Repeat: off, one, all, cycle (default)" },
    args: { mode: { type: "positional", required: false } },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        const mode = args.mode ?? "cycle";
        if (mode !== "off" && mode !== "one" && mode !== "all" && mode !== "cycle") {
          throw new CliError("usage: wv repeat [off|one|all|cycle]", Exit.usage);
        }
        return show(ctx, await client.call("player.repeat", { mode }));
      }),
  });

export const status = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "status", description: "Show what's playing" },
    args: {
      format: {
        type: "string",
        description: "template, e.g. '{artist} — {title} [{position}/{duration}]'",
      },
    },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        const s = await client.call("player.state", {});
        if (args.format !== undefined && !ctx.out.json) {
          return ctx.out.print(formatTemplate(args.format, s, (await ctx.config()).ui.icons));
        }
        return show(ctx, s);
      }),
  });
