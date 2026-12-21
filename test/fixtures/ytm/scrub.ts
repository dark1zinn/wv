/**
 * Scrubbing for logged-in YTM recordings (account, library, playlists): trims every row/tile list to a few
 * representative entries and replaces anything that could identify the account. Video, channel, album, playlist and
 * `setVideoId` ids become synthetic ones (consistently across all files of one scrubber), continuation tokens become
 * `fake-continuation-N` (request keys included, so replay still matches), opaque blobs (`params`, tracking/feedback
 * tokens, serialized contexts) are dropped, other base64-looking strings become a constant, user thumbnails a fake
 * avatar and thumbnail URLs lose their signed query.
 * Strings already containing `fake` are left alone, so re-scrubbing is stable.
 */
import type { Exchange } from "./replay.ts";

/** Rows kept per playlist page and tiles per library page. */
const MAX_ROWS = 5;

/** Keys holding opaque blobs; dropped. */
const OPAQUE_KEY_RE =
  /^(?:params|playerParams|serializedContextData|multiSelectParams|feedbackToken|\w+FeedbackToken|clickTrackingParams|trackingParams|serializedShareEntity|visitorData|responseId)$/;
const TOKEN_KEYS: Record<string, true> = { token: true, continuation: true };
const ENUM_RE = /^[A-Z][A-Z0-9_]*$/;
const BLOB_RE = /^[A-Za-z0-9_+/%=-]{16,}$/;
const CHANNEL_RE = /\bUC[\w-]{22}\b/g;
const ALBUM_RE = /\bMPRE[\w-]{8,}/g;
const PLAYLIST_RE = /\b(?:PL|LR|OLAK5uy_|RDCLAK5uy_)[\w-]{10,}/g;
const SET_VIDEO_ID_RE = /^[0-9A-F]{16}$/;
const FAKE_AVATAR = "https://yt3.ggpht.com/fake-avatar=s120";

type Json = unknown;

function isObject(v: Json): v is Record<string, Json> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function get(v: Json, ...path: string[]): Json {
  let cur = v;
  for (const p of path) cur = isObject(cur) ? cur[p] : undefined;
  return cur;
}

function rowKind(row: Json): string {
  const r = get(row, "musicResponsiveListItemRenderer");
  if (!isObject(r))
    return isObject(get(row, "continuationItemRenderer")) ? "continuation" : "other";
  if (r.musicItemRendererDisplayPolicy === "MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT")
    return "greyed";
  const flex = get(r, "flexColumns");
  const type = get(
    Array.isArray(flex) ? flex[0] : undefined,
    "musicResponsiveListItemFlexColumnRenderer",
    "text",
  );
  const runs = get(type, "runs");
  const vt = get(
    Array.isArray(runs) ? runs[0] : undefined,
    "navigationEndpoint",
    "watchEndpoint",
    "watchEndpointMusicSupportedConfigs",
    "watchEndpointMusicConfig",
    "musicVideoType",
  );
  return typeof vt === "string" ? vt : "other";
}

function tileKind(tile: Json): string {
  const t = get(tile, "musicTwoRowItemRenderer");
  if (!isObject(t)) return "other";
  const browseId = get(t, "navigationEndpoint", "browseEndpoint", "browseId");
  if (typeof browseId !== "string") return "create";
  if (browseId === "VLLM") return "liked";
  const menu = JSON.stringify(get(t, "menu") ?? null);
  if (menu.includes("playlistEditorEndpoint")) return "owned";
  const subtitle = JSON.stringify(get(t, "subtitle") ?? null);
  return subtitle.includes('"browseId":"UC') ? "saved" : "auto";
}

/** The first entry of each kind, then more in order, up to MAX_ROWS, in original order; continuations kept. */
function pick(items: Json[], kindOf: (item: Json) => string): Json[] {
  const keep = new Set<number>();
  const seen = new Set<string>();
  items.forEach((item, i) => {
    const kind = kindOf(item);
    if (kind === "continuation" || (!seen.has(kind) && keep.size < MAX_ROWS)) keep.add(i);
    seen.add(kind);
  });
  const rows = () => [...keep].filter((i) => kindOf(items[i]) !== "continuation").length;
  for (let i = 0; i < items.length && rows() < MAX_ROWS; i++) keep.add(i);
  return items.filter((_, i) => keep.has(i));
}

export interface Scrubber {
  scrub(exchanges: Exchange[]): Exchange[];
}

export function createScrubber(): Scrubber {
  const ids = new Map<string, string>();
  const videoIds = new Map<string, string>();
  let n = 0;
  const fake = (real: string, make: (i: number) => string): string => {
    if (real.includes("fake")) return real;
    let f = ids.get(real);
    if (!f) {
      f = make(++n);
      ids.set(real, f);
    }
    return f;
  };
  /** Same prefix and length as the real id, so id-shaped checks still hold. */
  const pad = (prefix: string, i: number, length: number) =>
    `${prefix}fake${i}`.padEnd(length, "x");

  const fakeToken = (t: string) => fake(decodeURIComponent(t), (i) => `fake-continuation-${i}`);

  /** Ids inside any string (keys and URLs included). */
  const fixIds = (s: string): string => {
    let out = s
      .replace(CHANNEL_RE, (m) => fake(m, (i) => pad("UC", i, 24)))
      .replace(ALBUM_RE, (m) => fake(m, (i) => `MPREb_fake${i}`))
      .replace(PLAYLIST_RE, (m) => {
        const prefix = /^(?:OLAK5uy_|RDCLAK5uy_|PL|LR)/.exec(m)?.[0] ?? "PL";
        return fake(m, (i) => pad(prefix, i, m.length));
      });
    for (const [real, f] of videoIds) out = out.replaceAll(real, f);
    return out;
  };

  const fixString = (s: string, key: string): string => {
    if (TOKEN_KEYS[key]) return fakeToken(s);
    if (key === "likeStatus") return "INDIFFERENT";
    if (key === "playlistSetVideoId" || SET_VIDEO_ID_RE.test(s))
      return fake(s, (i) => `FAKESET${String(i).padStart(9, "0")}`);
    if (/^https:\/\/yt3\./.test(s)) return FAKE_AVATAR;
    let out = s;
    if (/^https?:\/\//.test(s)) {
      out = s
        .replace(/\?.*$/, "")
        .replace(/\/vi(_webp)?\/([\w-]{11})\//, (_, webp: string | undefined, id: string) => {
          let f = videoIds.get(id);
          if (!f) {
            f = `fakeVid${String(videoIds.size + 1).padStart(4, "0")}`;
            videoIds.set(id, f);
          }
          return `/vi${webp ?? ""}/${f}/`;
        });
    }
    out = fixIds(out);
    if (!out.includes("fake") && !ENUM_RE.test(out) && BLOB_RE.test(out)) return "fake-blob";
    return out;
  };

  const trim = (parent: string, key: string, value: Json[]): Json[] => {
    if (
      (key === "contents" &&
        (parent === "musicPlaylistShelfRenderer" || parent === "musicPlaylistShelfContinuation")) ||
      (key === "continuationItems" && parent === "appendContinuationItemsAction")
    )
      return pick(value, rowKind);
    if (key === "items" && (parent === "gridRenderer" || parent === "gridContinuation"))
      return pick(value, tileKind);
    return value;
  };

  const trimAll = (value: Json, parent = ""): Json => {
    if (Array.isArray(value)) return value.map((v) => trimAll(v, parent));
    if (!isObject(value)) return value;
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value))
      out[k] = trimAll(Array.isArray(v) ? trim(parent, k, v) : v, k);
    return out;
  };

  const collectVideoIds = (value: Json): void => {
    if (Array.isArray(value)) value.forEach(collectVideoIds);
    else if (isObject(value))
      for (const [k, v] of Object.entries(value)) {
        if (k === "videoId" && typeof v === "string" && /^[\w-]{11}$/.test(v) && !videoIds.has(v))
          videoIds.set(v, `fakeVid${String(videoIds.size + 1).padStart(4, "0")}`);
        else collectVideoIds(v);
      }
  };

  const fixAll = (value: Json, key = ""): Json => {
    if (typeof value === "string") return fixString(value, key);
    if (Array.isArray(value)) return value.map((v) => fixAll(v, key));
    if (!isObject(value)) return value;
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) if (!OPAQUE_KEY_RE.test(k)) out[k] = fixAll(v, k);
    return out;
  };

  const fixKey = (key: string): string => {
    const m = /^(.*\|continuation=)(.*)$/.exec(key);
    return m ? `${fixIds(m[1] ?? "")}${fakeToken(m[2] ?? "")}` : fixIds(key);
  };

  return {
    scrub(exchanges) {
      const trimmed = exchanges.map((ex) => ({ ...ex, body: trimAll(ex.body) }));
      for (const ex of trimmed) collectVideoIds(ex.body);
      return trimmed.map((ex) => ({ ...ex, key: fixKey(ex.key), body: fixAll(ex.body) }));
    },
  };
}
