import type { Config } from "../core/config/schema.ts";
import { formatClock } from "../core/time.ts";
import type {
  DownloadEnqueueView,
  DownloadFormat,
  DownloadListView,
  DownloadStatus,
  DownloadView,
  Notifications,
} from "../ipc/protocol.ts";
import {
  type AccountServiceName,
  DownloadFormatSchema,
  DownloadStatusSchema,
  type HitKind,
  type SearchSource,
} from "../ipc/schema.ts";
import { CliError, Exit } from "./exit.ts";
import { parseService } from "./groups.ts";
import type { Out, Style } from "./output.ts";
import { parseSource } from "./resolve.ts";

/** Pure parts of `wv download` / `wv downloads` (PLAN §9.4, §16): argument parsing, job rendering, follow state. */

type Icons = Config["ui"]["icons"];
export type DownloadEvent = Notifications["download.progress"];

/** Never colour-only (PLAN §17.5): every status has its own shape. ASCII ones are two wide like `STATUS_GLYPHS`. */
export const DOWNLOAD_GLYPHS: Record<Icons, Record<DownloadStatus, string>> = {
  nerd: {
    queued: "\u{f017}",
    running: "\u{f019}",
    done: "\u{f00c}",
    failed: "\u{f00d}",
    canceled: "\u{f05e}",
  },
  unicode: { queued: "○", running: "↓", done: "✓", failed: "✗", canceled: "⊘" },
  ascii: { queued: "..", running: "->", done: "ok", failed: "xx", canceled: "--" },
};

const GLYPH_STYLE: Record<DownloadStatus, Style> = {
  queued: "dim",
  running: "cyan",
  done: "green",
  failed: "red",
  canceled: "dim",
};

/** What `wv download` was asked for, before anything is resolved against the daemon. */
export type EnqueueRequest =
  | { query: string; kinds?: HitKind[]; source?: SearchSource }
  | { playlist: string }
  | { liked: true; service?: AccountServiceName }
  | { current: true };

export interface EnqueueArgs {
  query: string;
  track?: boolean;
  album?: boolean;
  artist?: boolean;
  source?: string;
  playlist?: string;
  liked?: boolean;
  service?: string;
  current?: boolean;
}

/** Exactly one of QUERY, `--playlist`, `--liked`, `--current`; the narrowing flags only where they mean something. */
export function enqueueRequest(a: EnqueueArgs): EnqueueRequest {
  const given = [a.query !== "", a.playlist !== undefined, !!a.liked, !!a.current];
  if (given.filter(Boolean).length !== 1)
    throw new CliError("give one of QUERY, --playlist NAME, --liked or --current", Exit.usage);
  const kinds: HitKind[] = [];
  if (a.track) kinds.push("track");
  if (a.album) kinds.push("album");
  if (a.artist) kinds.push("artist");
  if ((kinds.length > 0 || a.source !== undefined) && a.query === "")
    throw new CliError("--track, --album, --artist and --source narrow a QUERY", Exit.usage);
  if (a.service !== undefined && !a.liked)
    throw new CliError("--service goes with --liked", Exit.usage);
  if (a.query !== "") {
    const source = parseSource(a.source);
    return {
      query: a.query,
      ...(kinds.length > 0 ? { kinds } : {}),
      ...(source ? { source } : {}),
    };
  }
  if (a.playlist !== undefined) {
    const name = a.playlist.trim();
    if (!name) throw new CliError("--playlist needs a NAME", Exit.usage);
    return { playlist: name };
  }
  if (a.liked) {
    const service = parseService(a.service, "--service");
    return { liked: true, ...(service ? { service } : {}) };
  }
  return { current: true };
}

export function parseFormat(value: string | undefined): DownloadFormat | undefined {
  if (value === undefined) return undefined;
  const format = DownloadFormatSchema.options.find((f) => f === value);
  if (!format)
    throw new CliError(
      `unknown --format ${value}; expected ${DownloadFormatSchema.options.join(", ")}`,
      Exit.usage,
    );
  return format;
}

/** `--status queued,failed`. */
export function parseStatuses(value: string | undefined): DownloadStatus[] | undefined {
  if (value === undefined) return undefined;
  const statuses = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statuses.length === 0)
    throw new CliError(
      `--status expects ${DownloadStatusSchema.options.join(",")} (comma-separated)`,
      Exit.usage,
    );
  for (const s of statuses)
    if (!DownloadStatusSchema.options.includes(s as DownloadStatus))
      throw new CliError(
        `unknown --status ${s}; expected ${DownloadStatusSchema.options.join(", ")}`,
        Exit.usage,
      );
  return [...new Set(statuses as DownloadStatus[])];
}

export function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1000)
    throw new CliError("--limit must be 1–1000", Exit.usage);
  return n;
}

/** Job ids for `cancel`/`retry`: positive integers, deduped. */
export function parseIds(args: string[]): number[] {
  const ids = args.map((a) => {
    const n = Number(a);
    if (!/^\d+$/.test(a) || n < 1)
      throw new CliError(`not a download id: ${a} (see wv downloads)`, Exit.usage);
    return n;
  });
  return [...new Set(ids)];
}

/** The single line `wv download` prints. */
export function enqueueSummary(r: DownloadEnqueueView, out: Out): string {
  const skipped = [
    r.skipped.downloaded > 0 ? `${r.skipped.downloaded} already downloaded` : null,
    r.skipped.active > 0 ? `${r.skipped.active} already queued` : null,
  ].filter(Boolean);
  const why = skipped.length > 0 ? ` (${skipped.join(", ")})` : "";
  if (r.ids.length === 0) return `nothing new to download${why}`;
  const n = r.ids.length;
  return `queued ${n} download${n === 1 ? "" : "s"}${why}${out.style("dim", " · wv downloads --follow")}`;
}

/** Decimal units, as yt-dlp and browsers show them. */
export function formatSpeed(bps: number): string {
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} MB/s`;
  if (bps >= 1e3) return `${Math.round(bps / 1e3)} kB/s`;
  return `${Math.round(bps)} B/s`;
}

function detail(j: DownloadView, out: Out, now: number): string {
  switch (j.status) {
    case "running": {
      const parts = [`${Math.floor(j.progress * 100)}%`];
      if (j.speedBps !== null) parts.push(formatSpeed(j.speedBps));
      if (j.etaS !== null) parts.push(`ETA ${formatClock(j.etaS * 1000)}`);
      return parts.join("  ");
    }
    case "queued":
      // A throttled or failed attempt holds the job back until nextAt.
      if (j.nextAt !== null && j.nextAt > now)
        return out.style(
          "dim",
          `${j.attempts > 0 ? "retry" : "starts"} in ${formatClock(j.nextAt - now)}`,
        );
      return "";
    case "failed": {
      const tries = j.attempts > 1 ? out.style("dim", ` (${j.attempts} attempts)`) : "";
      return `${out.style("red", j.error ?? "failed")}${tries}`;
    }
    case "done":
      return j.path ? out.style("dim", j.path) : "";
    case "canceled":
      return out.style("dim", "canceled");
  }
}

/** `  12  ↓ Title — Artist  opus  42%  1.2 MB/s  ETA 0:13`; `idWidth` aligns a list's ids. */
export function jobLine(
  j: DownloadView,
  out: Out,
  icons: Icons,
  idWidth = 0,
  now = Date.now(),
): string {
  const glyph = out.style(GLYPH_STYLE[j.status], DOWNLOAD_GLYPHS[icons][j.status]);
  const what = j.track
    ? `${j.track.title} — ${j.track.artists.join(", ") || "Unknown artist"}`
    : `track #${j.trackId}`;
  const tail = detail(j, out, now);
  return `${String(j.id).padStart(idWidth)}  ${glyph} ${what}  ${out.style("dim", j.format)}${tail ? `  ${tail}` : ""}`;
}

const COUNT_ORDER: DownloadStatus[] = ["running", "queued", "failed", "done", "canceled"];

/** `2 running · 5 queued · 1 failed`; zero counts left out. */
export function countsLine(counts: Record<DownloadStatus, number>): string {
  const parts = COUNT_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`);
  return parts.length > 0 ? parts.join(" · ") : "no downloads";
}

const RANK: Record<DownloadStatus, number> = {
  running: 0,
  queued: 1,
  failed: 2,
  done: 3,
  canceled: 3,
};

/** Active jobs on top; otherwise the daemon's order (newest first) is kept. */
export function sortJobs(jobs: Iterable<DownloadView>): DownloadView[] {
  return [...jobs].sort((a, b) => RANK[a.status] - RANK[b.status]);
}

export function isActive(counts: Record<DownloadStatus, number>): boolean {
  return counts.queued + counts.running > 0;
}

/** What `wv downloads --follow` knows: jobs by id, and counts over the whole table. */
export interface FollowState {
  jobs: Map<number, DownloadView>;
  counts: Record<DownloadStatus, number>;
}

export function followState(): FollowState {
  return { jobs: new Map(), counts: { queued: 0, running: 0, done: 0, failed: 0, canceled: 0 } };
}

/**
 * Fold one `download.progress` event in. `new`: a job not seen yet (no title; refetch the list), `status`: its
 * status changed, `progress`: only progress moved, `stale`: older than what's known (a list fetched meanwhile).
 */
export function applyEvent(
  state: FollowState,
  ev: DownloadEvent,
): "new" | "status" | "progress" | "stale" {
  const known = state.jobs.get(ev.id);
  if (known && ev.updatedAt < known.updatedAt) return "stale";
  state.jobs.set(ev.id, { ...ev, track: known?.track ?? null });
  if (!known) {
    // A best guess until the next list: the job may already be counted under an earlier status.
    state.counts[ev.status]++;
    return "new";
  }
  if (known.status === ev.status) return "progress";
  state.counts[known.status] = Math.max(0, state.counts[known.status] - 1);
  state.counts[ev.status]++;
  return "status";
}

/** A fresh `downloads.list`: its counts are authoritative; per job the newer of list and events wins. */
export function mergeList(state: FollowState, list: DownloadListView): void {
  state.counts = { ...list.counts };
  for (const job of list.jobs) {
    const known = state.jobs.get(job.id);
    if (!known || job.updatedAt >= known.updatedAt) state.jobs.set(job.id, job);
    else if (!known.track && job.track) known.track = job.track;
  }
}
