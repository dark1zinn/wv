import { formatClock } from "../../core/time.ts";
import type {
  DownloadStatus,
  DownloadView,
  PlayerSnapshot,
  PlayerStatus,
  ProviderView,
  RepeatMode,
  SearchHitView,
  TrackInfo,
} from "../../ipc/protocol.ts";
import type { AccountProviderName, AccountServiceName } from "../../ipc/schema.ts";
import { livePosition } from "../format.ts";

/** Daemon state as plain sentences for `wv --plain`: words for every state, no glyphs, nothing aligned by width. */

export const SERVICE_NAME: Record<AccountServiceName, string> = {
  spotify: "Spotify",
  ytmusic: "YouTube Music",
};

const PROVIDER_NAME: Record<AccountProviderName, string> = {
  "spotify-web": "Spotify (web login)",
  "spotify-api": "Spotify (developer app)",
  ytmusic: "YouTube Music",
};

const STATUS_WORD: Record<PlayerStatus, string> = {
  playing: "Playing",
  paused: "Paused",
  stopped: "Stopped",
};

export const REPEAT_WORDS: Record<RepeatMode, string> = {
  off: "repeat off",
  one: "repeat this track",
  all: "repeat the queue",
};

const AUTH_WORDS: Record<ProviderView["state"], string> = {
  ok: "signed in",
  expiring: "signed in",
  anonymous: "not signed in; works without an account",
  "needs-login": "not signed in",
  error: "not working",
  disabled: "turned off",
};

export function artistsText(artists: readonly string[]): string {
  return artists.join(", ") || "unknown artist";
}

export function trackText(t: { title: string; artists: readonly string[] }): string {
  return `${t.title} by ${artistsText(t.artists)}`;
}

/** A track in a list: title, artist and length. */
export function trackItem(t: { title: string; artists: readonly string[]; durationMs: number }) {
  return `${trackText(t)}, ${formatClock(t.durationMs)}`;
}

export function hitText(h: SearchHitView): string {
  const where = h.source === "ytmusic" ? ", on YouTube Music" : "";
  if (h.kind === "track" && h.track) return `${trackItem(h.track)}${where}`;
  return `${h.kind} ${h.label}${where}`;
}

/** "Playing: …" plus position, volume and modes, one sentence each. */
export function stateLines(s: PlayerSnapshot, now = Date.now()): string[] {
  const t = s.track;
  if (!t) return [s.queueLength === 0 ? "Stopped. The queue is empty." : "Stopped."];
  const dur = s.durationMs !== null ? formatClock(s.durationMs) : "unknown length";
  const notes = [
    t.source === "ytmusic" ? "Streaming from YouTube Music" : null,
    t.source === "spotify" ? "Playing on Spotify" : null,
    t.flagged ? "uncertain match" : null,
  ].filter(Boolean);
  return [
    `${STATUS_WORD[s.status]}: ${trackText(t)}${t.album ? `, from ${t.album}` : ""}.`,
    `${formatClock(livePosition(s, now))} of ${dur}, track ${s.index + 1} of ${s.queueLength}.`,
    `${s.muted ? "Muted" : `Volume ${s.volume} percent`}, shuffle ${s.shuffle ? "on" : "off"}, ${REPEAT_WORDS[s.repeat]}.`,
    ...(notes.length > 0 ? [`${notes.join(", ")}.`.replace(/^./, (c) => c.toUpperCase())] : []),
  ];
}

/** One line after a command changed playback: what plays now. */
export function stateLine(s: PlayerSnapshot): string {
  return s.track ? `${STATUS_WORD[s.status]}: ${trackText(s.track)}.` : stateLines(s)[0]!;
}

export function announceTrack(t: TrackInfo | null): string {
  return t ? `Now playing: ${trackText(t)}.` : "Playback stopped.";
}

const JOB_WORD: Record<DownloadStatus, string> = {
  queued: "waiting",
  running: "downloading",
  done: "done",
  failed: "failed",
  canceled: "canceled",
};

export function jobText(j: DownloadView): string {
  const what = j.track ? trackText(j.track) : `track ${j.trackId}`;
  let state = JOB_WORD[j.status];
  if (j.status === "running") {
    state += `, ${Math.floor(j.progress * 100)} percent`;
    if (j.etaS !== null) state += `, ${formatClock(j.etaS * 1000)} left`;
  } else if (j.status === "failed" && j.error) state += `: ${j.error}`;
  return `${what}: ${state}`;
}

const COUNT_ORDER: DownloadStatus[] = ["running", "queued", "failed", "done", "canceled"];

export function jobCounts(counts: Record<DownloadStatus, number>): string {
  const parts = COUNT_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${JOB_WORD[s]}`);
  return parts.length > 0 ? `Downloads: ${parts.join(", ")}.` : "No downloads.";
}

export function providerLines(p: ProviderView): string[] {
  const signedIn = p.state === "ok" || p.state === "expiring";
  const who = signedIn && p.account ? ` as ${p.account.name}` : "";
  const expiring = p.state === "expiring" ? ", but the login expires soon" : "";
  const roles = p.roles.length > 0 ? ` Used for ${p.roles.join(", ")}.` : "";
  return [
    `${PROVIDER_NAME[p.id]}: ${AUTH_WORDS[p.state]}${who}${expiring}.${roles}`,
    ...(p.message ? [`  ${p.message}`] : []),
  ];
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
