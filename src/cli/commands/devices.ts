import { defineCommand } from "citty";
import type { Config } from "../../core/config/schema.ts";
import type { SpotifySourceView } from "../../ipc/protocol.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { ENGINE_NAME } from "../format.ts";
import { STATUS_GLYPHS } from "../glyphs.ts";
import type { Out } from "../output.ts";

/** `wv devices`: the Spotify devices wv can play on, and why Spotify can't play when it can't (PLAN §6.4). */

export function devicesLines(
  v: SpotifySourceView,
  out: Out,
  icons: Config["ui"]["icons"],
): string[] {
  const g = STATUS_GLYPHS[icons];
  const lines = [
    v.enabled
      ? `Spotify source: on · ${ENGINE_NAME[v.engine]}`
      : `Spotify source: off ${out.style("dim", "· turn on (needs Premium): wv config set sources.spotify.enabled true")}`,
  ];
  if (v.devices.length === 0) lines.push(out.style("dim", "  No Spotify devices online"));
  const w = Math.max(0, ...v.devices.map((d) => Bun.stringWidth(d.name)));
  for (const d of v.devices) {
    const notes = [
      d.type,
      d.active ? "active" : "",
      d.restricted ? "restricted: refuses remote control" : "",
      d.selected ? "wv plays here" : "",
    ].filter(Boolean);
    const name = d.name + " ".repeat(w - Bun.stringWidth(d.name));
    const text = `${d.selected ? "*" : " "} ${name}  ${notes.join(" · ")}`;
    lines.push(`  ${d.selected ? out.style("bold", text) : text}`);
  }
  if (v.problem) {
    lines.push(out.style("yellow", `${g.warn} Spotify can't play: ${v.problem}`));
    lines.push(out.style("dim", "  YouTube Music plays meanwhile"));
  }
  return lines;
}

export function devices(ctx: CliContext) {
  return defineCommand({
    meta: { name: "devices", description: "Spotify devices wv can play on (Spotify as a source)" },
    run: () =>
      withDaemon(ctx, async (client) => {
        const view = await client.call("spotify.devices", {});
        if (ctx.out.json) return ctx.out.data({ ...view });
        const icons = (await ctx.config()).ui.icons;
        for (const line of devicesLines(view, ctx.out, icons)) ctx.out.print(line);
      }),
  });
}
