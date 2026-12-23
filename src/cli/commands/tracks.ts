import { defineCommand } from "citty";
import type { RpcClient } from "../../ipc/client.ts";
import type { Params } from "../../ipc/schema.ts";
import { positional } from "../args.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { parseService } from "../groups.ts";
import { hitTarget, resolveQuery } from "../resolve.ts";

/** `wv like`, `wv unlike` (PLAN §7.2) and manual track links `wv link`, `wv unlink` (PLAN §7.1, §16). */

export const like = (ctx: CliContext, on: boolean) =>
  defineCommand({
    meta: {
      name: on ? "like" : "unlike",
      description: `${on ? "Like" : "Unlike"} a track on your accounts (no query: the playing one)`,
    },
    args: { query: positional({ many: true, required: false, description: "track to find" }) },
    run: ({ args }) => {
      const query = args._.join(" ").trim();
      return withDaemon(ctx, async (client) => {
        const hit = query ? await resolveQuery(ctx, client, query, ["track"]) : undefined;
        let target: Params<"library.like">["target"];
        if (hit) {
          const t = hitTarget(hit);
          // resolveQuery was limited to tracks.
          if ("kind" in t && t.kind === "track") target = { kind: "track", id: t.id };
          else if ("ref" in t) target = { ref: t.ref };
          else throw new CliError(`"${query}" isn't a track`, Exit.usage);
        }
        const r = await client.call(
          "library.like",
          target ? { on, target } : { on, current: true },
        );
        const verb = on ? "liked" : "unliked";
        const done = r.services
          .filter((s) => s.ok && s.unresolved < r.trackIds.length)
          .map((s) => s.service);
        if (r.services.some((s) => !s.ok)) process.exitCode = Exit.provider;
        if (ctx.out.json) return ctx.out.data({ ...r });
        const what = hit ? ` ${ctx.out.style("bold", hit.label)}` : "";
        if (r.services.length === 0) ctx.out.print(`${verb}${what} (no service in likes.write_to)`);
        else if (done.length > 0) ctx.out.print(`${verb}${what} on ${done.join(", ")}`);
        for (const s of r.services) {
          if (!s.ok) ctx.out.error(`${s.service}: ${ctx.out.style("red", s.error ?? "failed")}`);
          else if (s.unresolved > 0)
            ctx.out.error(
              ctx.out.style(
                "yellow",
                `${s.unresolved} track${s.unresolved === 1 ? " has" : "s have"} no confident match on ${s.service} (wv sync issues)`,
              ),
            );
        }
      });
    },
  });

/** A local catalog track: a numeric track id, or a query resolved against the local library. */
async function localTrack(
  ctx: CliContext,
  client: RpcClient,
  arg: string,
): Promise<{ id: number; label: string }> {
  if (/^\d+$/.test(arg)) return { id: Number(arg), label: `#${arg}` };
  const hit = await resolveQuery(ctx, client, arg, ["track"], "local");
  if (hit.id === undefined) throw new CliError(`"${arg}" isn't in the catalog`, Exit.notFound);
  return { id: hit.id, label: hit.label };
}

export const link = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "link",
      description:
        "Mark two tracks as the same song (link A B), or pin one to a service item (link A --service S --id ID)",
    },
    args: {
      a: { type: "positional", required: true, description: "track (query or id) to keep" },
      // With --service, every word belongs to A.
      b: positional({ many: true, required: false, description: "track merged into A" }),
      service: { type: "string", description: "with --id: spotify or ytmusic" },
      id: { type: "string", description: "the service's id of the right track" },
    },
    run: ({ args }) => {
      const service = parseService(args.service, "--service");
      if ((service === undefined) !== (args.id === undefined))
        throw new CliError("--service and --id go together", Exit.usage);
      if (!service && args._.length !== 2)
        throw new CliError("wv link takes two tracks, or one with --service and --id", Exit.usage);
      return withDaemon(ctx, async (client) => {
        if (service) {
          const t = await localTrack(ctx, client, args._.join(" "));
          const r = await client.call("match.pin", {
            trackId: t.id,
            service,
            externalId: args.id!,
          });
          if (ctx.out.json) return ctx.out.data({ ...r });
          return ctx.out.print(`pinned ${ctx.out.style("bold", t.label)} to ${service} ${args.id}`);
        }
        const keep = await localTrack(ctx, client, args._[0]!);
        const drop = await localTrack(ctx, client, args._[1]!);
        if (keep.id === drop.id) throw new CliError("both name the same track", Exit.usage);
        const r = await client.call("match.merge", { keep: keep.id, drop: drop.id });
        if (ctx.out.json) return ctx.out.data({ ...r });
        ctx.out.print(
          `merged ${ctx.out.style("bold", drop.label)} into ${ctx.out.style("bold", keep.label)} (track ${r.trackId})`,
        );
      });
    },
  });

export const unlink = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "unlink", description: "Split a service's match off a track (wrong match)" },
    args: {
      track: positional({ many: true, required: true, description: "track (query or id)" }),
      service: { type: "string", required: true, description: "spotify or ytmusic" },
    },
    run: ({ args }) => {
      const service = parseService(args.service, "--service");
      if (!service) throw new CliError("--service spotify|ytmusic is required", Exit.usage);
      return withDaemon(ctx, async (client) => {
        const t = await localTrack(ctx, client, args._.join(" "));
        const r = await client.call("match.split", { trackId: t.id, service });
        if (ctx.out.json) return ctx.out.data({ ...r });
        ctx.out.print(
          `split ${service} off ${ctx.out.style("bold", t.label)} (now track ${r.trackId})`,
        );
      });
    },
  });
