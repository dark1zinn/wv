import type { Config } from "../../../core/config/schema.ts";
import type { PlayerSnapshot } from "../../../ipc/protocol.ts";
import type { TrackFacts } from "../hub.ts";

/**
 * What Discord shows for the player's state (PLAN §19, §22). Pure: the service decides when to send it. Only public
 * facts go out: titles, artists, album, https cover and service URLs, never a file path or an account name.
 */

export interface DiscordButton {
  label: string;
  url: string;
}

export interface DiscordActivity {
  /** 2 = Listening ("Listening to wv"). */
  type: 2;
  /** 2 = the member list shows `details` (the song) instead of the app name. */
  status_display_type: 2;
  details: string;
  state?: string;
  timestamps?: { start: number; end?: number };
  assets: {
    large_image: string;
    large_text?: string;
    small_image: "ytmusic" | "spotify" | "local" | "paused";
    small_text: string;
  };
  buttons?: DiscordButton[];
}

export type DiscordConfig = Config["discord"];

/** The app's own image, uploaded in the Developer Portal. */
export const DEFAULT_ASSET = "wv";
const TEXT_MIN = 2;
const TEXT_MAX = 128;
/** Longer image URLs are rejected with the whole activity. */
const IMAGE_MAX = 256;
const BUTTON_LABEL_BYTES = 32;
const BUTTON_URL_MAX = 512;
const BUTTONS_MAX = 2;
/** Invisible and not whitespace, so Discord doesn't trim it away: pads a 1-character text to the minimum. */
const PAD = "\u200b";
/** Timestamps closer than this are the same position: sending would only nudge the bar. */
export const SAME_POSITION_MS = 5000;

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
/** An absolute path or file URL in a tag (untagged files named after their path). */
const PATH_LIKE = /^(?:\/|~\/|[A-Za-z]:[\\/]|file:)/;

export function buildActivity(
  s: PlayerSnapshot,
  facts: TrackFacts | null,
  config: DiscordConfig,
  now: number,
): DiscordActivity | null {
  const t = s.track;
  if (!t || s.status === "stopped") return null;
  const paused = s.status === "paused";
  if (paused && !config.show_when_paused) return null;
  if (config.hide_local_files && t.source === "local") return null;
  if (blocked(config.blocklist, t.title, t.artists, t.album)) return null;

  const spotifyId = facts?.spotifyId ?? null;
  const videoId = facts?.videoId ?? null;
  const art = facts?.artUrl;
  const album = fitText(t.album);
  const state = fitText(t.artists.map(publicText).filter(Boolean).join(", "));
  const small: Pick<DiscordActivity["assets"], "small_image" | "small_text"> = paused
    ? { small_image: "paused", small_text: "Paused" }
    : t.source === "local"
      ? { small_image: "local", small_text: "Local file" }
      : t.source === "spotify"
        ? { small_image: "spotify", small_text: "via Spotify" }
        : { small_image: "ytmusic", small_text: "via YouTube Music" };
  const activity: DiscordActivity = {
    type: 2,
    status_display_type: 2,
    details: fitText(t.title) ?? "Untitled",
    ...(state && { state }),
    assets: {
      large_image: art?.startsWith("https://") && art.length <= IMAGE_MAX ? art : DEFAULT_ASSET,
      ...(album && { large_text: album }),
      ...small,
    },
  };
  if (!paused) {
    const duration = s.durationMs ?? (t.durationMs > 0 ? t.durationMs : null);
    const sampled = s.status === "playing" ? s.positionMs + (now - s.sampledAt) : s.positionMs;
    const position = Math.max(0, duration === null ? sampled : Math.min(sampled, duration));
    const start = Math.round(now - position);
    activity.timestamps = duration ? { start, end: start + Math.round(duration) } : { start };
  }
  if (config.buttons) {
    const buttons = [
      spotifyId !== null &&
        SPOTIFY_ID.test(spotifyId) && {
          label: "Open in Spotify",
          url: `https://open.spotify.com/track/${spotifyId}`,
        },
      videoId !== null &&
        VIDEO_ID.test(videoId) && {
          label: "Open in YT Music",
          url: `https://music.youtube.com/watch?v=${videoId}`,
        },
    ]
      .filter(
        (b): b is DiscordButton =>
          !!b &&
          Buffer.byteLength(b.label) <= BUTTON_LABEL_BYTES &&
          b.url.startsWith("https://") &&
          b.url.length <= BUTTON_URL_MAX,
      )
      .slice(0, BUTTONS_MAX);
    if (buttons.length > 0) activity.buttons = buttons;
  }
  return activity;
}

/** Whether sending `b` after `a` would change nothing but nudge the progress bar by less than `SAME_POSITION_MS`. */
export function sameActivity(a: DiscordActivity | null, b: DiscordActivity | null): boolean {
  if (a === null || b === null) return a === b;
  const { timestamps: ta, ...ra } = a;
  const { timestamps: tb, ...rb } = b;
  if (JSON.stringify(ra) !== JSON.stringify(rb)) return false;
  if (!ta || !tb) return !ta && !tb;
  if (Math.abs(ta.start - tb.start) > SAME_POSITION_MS) return false;
  if (ta.end === undefined || tb.end === undefined) return ta.end === tb.end;
  return Math.abs(ta.end - tb.end) <= SAME_POSITION_MS;
}

/**
 * An entry matches an artist exactly (ignoring case), or appears anywhere in the title or album.
 */
export function blocked(
  blocklist: readonly string[],
  title: string,
  artists: readonly string[],
  album: string | null,
): boolean {
  if (blocklist.length === 0) return false;
  const lowerArtists = artists.map((a) => a.trim().toLowerCase());
  const lowerTitle = title.toLowerCase();
  const lowerAlbum = album?.toLowerCase() ?? "";
  return blocklist.some((raw) => {
    const e = raw.trim().toLowerCase();
    return (
      e !== "" && (lowerArtists.includes(e) || lowerTitle.includes(e) || lowerAlbum.includes(e))
    );
  });
}

/**
 * Discord's 2–128 character limit: a 1-character text is padded, a long one cut at a code point (never between the
 * halves of a surrogate pair) with an ellipsis. Measured in UTF-16 units, which is never less than the code points
 * Discord counts. null for nothing to show.
 */
export function fitText(raw: string | null | undefined): string | null {
  const s = publicText(raw);
  if (!s) return null;
  if (s.length > TEXT_MAX) {
    let end = TEXT_MAX - 1;
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    return `${s.slice(0, end)}…`;
  }
  return [...s].length < TEXT_MIN ? s + PAD : s;
}

/** Trimmed, and a tag that holds a path reduced to its file name (PLAN §22). */
function publicText(raw: string | null | undefined): string {
  const s = raw?.replace(/\s+/g, " ").trim() ?? "";
  return PATH_LIKE.test(s) ? (s.split(/[\\/]/).pop() ?? "").trim() : s;
}
