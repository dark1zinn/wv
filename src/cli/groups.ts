import type {
  GroupPlanView,
  GroupSyncView,
  GroupView,
  IssueView,
  PlanSideView,
  PlaylistView,
  TrackInfo,
} from "../ipc/protocol.ts";
import {
  type AccountServiceName,
  AccountServiceSchema,
  type GroupMode,
  GroupModeSchema,
} from "../ipc/schema.ts";
import { CliError, Exit } from "./exit.ts";
import type { Out } from "./output.ts";

/** Pure parts of the playlist-group commands (PLAN §7.3, §16): name matching, mode parsing, plan rendering. */

/** Source badges (PLAN §7.3). */
export const BADGE: Record<AccountServiceName, string> = { spotify: "S", ytmusic: "Y" };

export function parseService(
  value: string | undefined,
  flag = "--source",
): AccountServiceName | undefined {
  if (value === undefined) return undefined;
  if (!AccountServiceSchema.options.includes(value as AccountServiceName))
    throw new CliError(`unknown ${flag} ${value}; expected spotify or ytmusic`, Exit.usage);
  return value as AccountServiceName;
}

/** `view`, `mirror`, `mirror:<service>` or `push:<service>`; the service is the group's primary. */
export function parseLinkMode(value: string): { mode: GroupMode; primary?: AccountServiceName } {
  const [mode, service, extra] = value.split(":");
  if (!GroupModeSchema.options.includes(mode as GroupMode) || extra !== undefined)
    throw new CliError(
      `unknown --mode ${value}; expected view, mirror or push:spotify|ytmusic`,
      Exit.usage,
    );
  if (service === undefined) {
    if (mode === "push")
      throw new CliError("--mode push needs a source: push:spotify or push:ytmusic", Exit.usage);
    return { mode: mode as GroupMode };
  }
  if (mode === "view") throw new CliError("--mode view takes no service", Exit.usage);
  return { mode: mode as GroupMode, primary: parseService(service, "--mode service")! };
}

/** Items whose name matches: exact (case-insensitive), then prefix, then substring; the first non-empty tier. */
export function matchTier<T>(items: T[], name: string, names: (item: T) => string[]): T[] {
  const q = name.toLowerCase();
  const tests = [
    (n: string) => n === q,
    (n: string) => n.startsWith(q),
    (n: string) => n.includes(q),
  ];
  for (const test of tests) {
    const hits = items.filter((it) => names(it).some((n) => test(n.toLowerCase())));
    if (hits.length > 0) return hits;
  }
  return [];
}

export type Named = { group: GroupView } | { playlist: PlaylistView };

/**
 * `wv playlist NAME`: groups and playlists by name. A playlist whose group matches too is left out, so the group of
 * "Chill" (S) and "Chill" (Y) wins over its members; `--source` (playlists only) still reaches one member.
 */
export function matchPlaylistOrGroup(
  playlists: PlaylistView[],
  groups: GroupView[],
  name: string,
): Named[] {
  const items: Named[] = [
    ...groups.map((group) => ({ group })),
    ...playlists.map((playlist) => ({ playlist })),
  ];
  const hits = matchTier(items, name, (it) => ["group" in it ? it.group.name : it.playlist.name]);
  const grouped = new Set(
    hits.flatMap((it) => ("group" in it ? it.group.members.map((m) => m.id) : [])),
  );
  return hits.filter((it) => "group" in it || !grouped.has(it.playlist.id));
}

/** Groups by their name or a member playlist's name (`wv sync --playlist`, `wv playlist unlink`). */
export function matchGroups(groups: GroupView[], name: string): GroupView[] {
  return matchTier(groups, name, (g) => [g.name, ...g.members.map((m) => m.name)]);
}

export function groupBadge(g: GroupView): string {
  const services = new Set(g.members.map((m) => m.service));
  return AccountServiceSchema.options
    .filter((s) => services.has(s))
    .map((s) => BADGE[s])
    .join("+");
}

/** Quote an argument for a copy-pasteable shell command. */
export function shellQuote(s: string): string {
  return /^[\w./:@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

export function confirmHint(name: string): string {
  return `wv sync --playlist ${shellQuote(name)} --confirm`;
}

function brief(t: TrackInfo): string {
  return `${t.title} — ${t.artists.join(", ") || "Unknown artist"}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function sideCounts(side: PlanSideView): string {
  const parts = [`${side.add.length} to add`, `${side.remove.length} to remove`];
  if (side.unresolved.length > 0) parts.push(`${side.unresolved.length} unresolved`);
  return parts.join(", ");
}

/** A plan per side: `+` adds, `-` removes, `?` tracks without a confident match there, then the counts. */
export function planLines(plan: GroupPlanView, out: Out): string[] {
  const lines = [
    `${out.style("bold", plan.name)}  ${out.style("dim", plan.mode)}${plan.empty ? out.style("dim", "  nothing to change") : ""}`,
  ];
  if (plan.empty) return lines;
  for (const side of plan.sides) {
    lines.push(`  ${BADGE[side.service]} ${side.service}: ${side.playlistName}`);
    for (const t of side.add) lines.push(`    ${out.style("green", `+ ${brief(t)}`)}`);
    for (const t of side.remove) lines.push(`    ${out.style("red", `- ${brief(t)}`)}`);
    for (const u of side.unresolved) {
      const why =
        u.reason === "unmatched"
          ? "unmatched"
          : `low confidence${u.score !== undefined ? ` ${Number(u.score.toFixed(2))}` : ""}`;
      lines.push(`    ${out.style("yellow", `? ${brief(u.track)} (${why})`)}`);
    }
    lines.push(`    ${out.style("dim", sideCounts(side))}`);
  }
  return lines;
}

/** `wv sync issues`: id, kind, service, track, playlist, detail in aligned columns (header first). */
export function issueTable(issues: IssueView[]): string[] {
  const rows = [
    ["ID", "KIND", "SERVICE", "TRACK", "PLAYLIST", "DETAIL"],
    ...issues.map((i) => [
      String(i.id),
      i.kind.replace("_", " "),
      i.service ?? "-",
      i.track ? brief(i.track) : "-",
      i.playlist?.name ?? "-",
      i.detail ?? "",
    ]),
  ];
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) =>
    r
      .map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]!)))
      .join("  ")
      .trimEnd(),
  );
}

const SKIPPED: Record<NonNullable<GroupSyncView["skipped"]>, string> = {
  view: "view group, nothing to write",
  unconfirmed: "waiting for confirmation",
  "not-pulled": "not pulled yet",
  "logged-out": "a member's account is logged out",
};

/** One group's sync result; a plan that wasn't applied (dry run, unconfirmed) is printed in full. */
export function groupResultLines(g: GroupSyncView, out: Out): string[] {
  const head = out.style("bold", g.name);
  if (g.error) return [`${head}: ${out.style("red", `error: ${g.error}`)}`];
  if (g.skipped) {
    const hint = g.skipped === "unconfirmed" ? `; run ${confirmHint(g.name)}` : "";
    const lines = [`${head}: ${out.style("yellow", `skipped (${SKIPPED[g.skipped]})`)}${hint}`];
    if (g.plan && !g.plan.empty) lines.push(...planLines(g.plan, out).slice(1));
    return lines;
  }
  if (!g.applied) {
    if (!g.plan) return [`${head}: ${out.style("dim", "nothing planned")}`];
    return [`${head}: plan`, ...planLines(g.plan, out).slice(1)];
  }
  if (!g.plan || g.plan.empty) return [`${head}: ${out.style("dim", "up to date")}`];
  const sides = g.plan.sides
    .filter((s) => s.add.length + s.remove.length + s.unresolved.length > 0)
    .map((s) => {
      const unresolved =
        s.unresolved.length > 0
          ? out.style("yellow", `, ${plural(s.unresolved.length, "unresolved track")}`)
          : "";
      return `${s.service} +${s.add.length} -${s.remove.length}${unresolved}`;
    });
  const issues = g.plan.sides.some((s) => s.unresolved.length > 0) ? " (wv sync issues)" : "";
  return [`${head}: ${out.style("green", "applied")} ${sides.join(", ")}${issues}`];
}
