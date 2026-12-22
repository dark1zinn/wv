import type { Config } from "../core/config/schema.ts";
import { formatClock } from "../core/time.ts";
import type { EngineKind, PlayerSnapshot, PlayerStatus, TrackInfo } from "../ipc/protocol.ts";
import { STATUS_GLYPHS } from "./glyphs.ts";
import type { Out } from "./output.ts";

/** Human-readable renderings of daemon state for the CLI (PLAN §16 "Output"). */

type Icons = Config["ui"]["icons"];

export const PLAYER_GLYPHS: Record<Icons, Record<PlayerStatus, string>> = {
  nerd: { playing: "\u{f04b}", paused: "\u{f04c}", stopped: "\u{f04d}" },
  unicode: { playing: "▶", paused: "⏸", stopped: "■" },
  ascii: { playing: ">", paused: "||", stopped: "[]" },
};

/** What plays the audio: mpv in wv, or a Spotify device wv remote-controls. */
export const ENGINE_NAME: Record<EngineKind, string> = {
  mpv: "mpv",
  "spotify-connect": "Spotify Connect",
  librespot: "librespot",
};

/** Where the playing track's audio comes from; local files go without saying. */
function viaText(s: PlayerSnapshot, t: TrackInfo): string | null {
  switch (t.source) {
    case "local":
      return null;
    case "ytmusic":
      return "YouTube Music";
    case "spotify":
      return s.engine === "librespot" ? "Spotify via librespot" : "Spotify Connect";
  }
}

export function trackLine(t: TrackInfo): string {
  return `${t.title} — ${t.artists.join(", ") || "Unknown artist"}${t.album ? ` · ${t.album}` : ""}`;
}

/** Interpolated position: snapshots carry the sample time so a playing position can be advanced locally. */
export function livePosition(s: PlayerSnapshot, now = Date.now()): number {
  const pos = s.status === "playing" ? s.positionMs + (now - s.sampledAt) : s.positionMs;
  return s.durationMs !== null ? Math.min(pos, s.durationMs) : pos;
}

export function statusLines(s: PlayerSnapshot, out: Out, icons: Icons): string[] {
  const glyph = PLAYER_GLYPHS[icons][s.status];
  if (!s.track) return [`${glyph} ${s.status}${s.queueLength === 0 ? " (queue empty)" : ""}`];
  const time = `${formatClock(livePosition(s))} / ${s.durationMs !== null ? formatClock(s.durationMs) : "--:--"}`;
  const vol = s.muted ? "muted" : `vol ${s.volume}%`;
  const from = viaText(s, s.track);
  const via = from ? out.style("dim", ` · ${from}`) : "";
  const flag = s.track.flagged
    ? ` ${out.style("yellow", `${STATUS_GLYPHS[icons].warn} uncertain match`)}`
    : "";
  return [
    `${out.style("bold", glyph)} ${out.style("bold", s.track.title)} — ${s.track.artists.join(", ")}${
      s.track.album ? out.style("dim", ` · ${s.track.album}`) : ""
    }${via}${flag}`,
    `  ${time}  ${vol}  shuffle ${s.shuffle ? "on" : "off"}  repeat ${s.repeat}  ${out.style(
      "dim",
      `(${s.index + 1}/${s.queueLength})`,
    )}`,
  ];
}

/** `wv status --format '{artist} — {title} [{position}/{duration}]'`. Unknown tokens stay as written. */
export function formatTemplate(template: string, s: PlayerSnapshot, icons: Icons): string {
  const t = s.track;
  const values: Record<string, string> = {
    status: s.status,
    icon: PLAYER_GLYPHS[icons][s.status],
    title: t?.title ?? "",
    artist: t?.artists[0] ?? "",
    artists: t?.artists.join(", ") ?? "",
    album: t?.album ?? "",
    year: t?.year != null ? String(t.year) : "",
    position: formatClock(livePosition(s)),
    duration: s.durationMs !== null ? formatClock(s.durationMs) : "",
    volume: String(s.volume),
    muted: s.muted ? "muted" : "",
    shuffle: s.shuffle ? "on" : "off",
    repeat: s.repeat,
    source: t?.source ?? "",
    index: String(s.index + 1),
    length: String(s.queueLength),
  };
  return template.replace(/\{(\w+)\}/g, (m, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : m,
  );
}
