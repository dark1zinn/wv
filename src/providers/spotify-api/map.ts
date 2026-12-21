/**
 * Spotify Web API JSON → provider types (PLAN §6.4). Shapes follow the Personal-tier OpenAPI spec (Dec 2026): playlist
 * entries carry the track in `item` (the deprecated `track` is the fallback), playlist counts in `items.total` (the
 * deprecated `tracks.total` is the fallback), and `/me` no longer reports `product`. Unknown fields are ignored; items
 * that aren't playable catalog tracks are skipped through `SkipFn`.
 */
import * as v from "valibot";
import type {
  AccountInfo,
  LikedEntry,
  Page,
  PlaylistEntry,
  ProviderPlaylist,
  ProviderTrack,
} from "../types.ts";

export type SkipFn = (reason: string, item: { id?: string; title?: string }) => void;

const ImageSchema = v.object({
  url: v.string(),
  width: v.nullish(v.number()),
  height: v.nullish(v.number()),
});
const ImagesSchema = v.nullish(v.array(ImageSchema));

/** Largest image (Spotify lists them largest first, but don't rely on it). */
function largestImage(images: v.InferOutput<typeof ImagesSchema>): string | undefined {
  let best: { url: string; area: number } | undefined;
  for (const img of images ?? []) {
    const area = (img.width ?? 0) * (img.height ?? 0);
    if (!best || area > best.area) best = { url: img.url, area };
  }
  return best?.url;
}

const TrackSchema = v.object({
  type: v.literal("track"),
  id: v.pipe(v.string(), v.minLength(1)),
  name: v.string(),
  duration_ms: v.number(),
  artists: v.array(v.object({ id: v.nullish(v.string()), name: v.nullish(v.string()) })),
  album: v.nullish(
    v.object({
      id: v.nullish(v.string()),
      name: v.nullish(v.string()),
      images: ImagesSchema,
      release_date: v.nullish(v.string()),
    }),
  ),
  explicit: v.nullish(v.boolean()),
  external_ids: v.nullish(v.object({ isrc: v.nullish(v.string()) })),
  track_number: v.nullish(v.number()),
  disc_number: v.nullish(v.number()),
});

/** Peeks at an unparsed item's identity for skip logs. */
function describe(raw: unknown): { id?: string; title?: string } {
  if (typeof raw !== "object" || raw === null) return {};
  const out: { id?: string; title?: string } = {};
  if ("id" in raw && typeof raw.id === "string") out.id = raw.id;
  if ("name" in raw && typeof raw.name === "string") out.title = raw.name;
  return out;
}

/** A Web API track object → ProviderTrack, or null (skipped) for episodes, local files and unusable entries. */
export function mapTrack(raw: unknown, skip: SkipFn): ProviderTrack | null {
  if (raw === null || raw === undefined) {
    skip("unavailable", {});
    return null;
  }
  if (typeof raw === "object") {
    if ("type" in raw && raw.type === "episode") {
      skip("episode", describe(raw));
      return null;
    }
    // Without additional_types=episode, Spotify used to disguise episodes as `type: "track"` with `episode: true`.
    if ("episode" in raw && raw.episode === true) {
      skip("episode", describe(raw));
      return null;
    }
    if ("is_local" in raw && raw.is_local === true) {
      skip("local", describe(raw));
      return null;
    }
  }
  const parsed = v.safeParse(TrackSchema, raw);
  if (!parsed.success) {
    skip("unparseable", describe(raw));
    return null;
  }
  const t = parsed.output;
  if (t.duration_ms <= 0) {
    skip("no duration", { id: t.id, title: t.name });
    return null;
  }
  const track: ProviderTrack = {
    provider: "spotify",
    id: t.id,
    title: t.name,
    artists: t.artists.flatMap((a) =>
      a.name ? [a.id ? { id: a.id, name: a.name } : { name: a.name }] : [],
    ),
    durationMs: t.duration_ms,
  };
  const artUrl = largestImage(t.album?.images);
  if (t.album?.name) {
    const album: NonNullable<ProviderTrack["album"]> = { name: t.album.name };
    if (t.album.id) album.id = t.album.id;
    if (artUrl) album.artUrl = artUrl;
    const year = Number.parseInt(t.album.release_date?.slice(0, 4) ?? "", 10);
    if (year > 0) album.year = year;
    if (t.track_number) album.trackNo = t.track_number;
    if (t.disc_number) album.discNo = t.disc_number;
    track.album = album;
  }
  if (t.external_ids?.isrc) track.isrc = t.external_ids.isrc.toUpperCase();
  if (t.explicit != null) track.explicit = t.explicit;
  if (artUrl) track.artUrl = artUrl;
  return track;
}

const UserSchema = v.object({
  id: v.string(),
  display_name: v.nullish(v.string()),
  /** Removed from the Web API in Feb 2026; read when a response still has it. */
  product: v.optional(v.string()),
});

export function mapUser(raw: unknown): AccountInfo {
  const u = v.parse(UserSchema, raw);
  const info: AccountInfo = { id: u.id, name: u.display_name || u.id };
  if (u.product !== undefined) info.premium = u.product === "premium";
  return info;
}

const PlaylistSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  name: v.string(),
  description: v.nullish(v.string()),
  collaborative: v.nullish(v.boolean()),
  owner: v.nullish(v.object({ id: v.nullish(v.string()), display_name: v.nullish(v.string()) })),
  snapshot_id: v.nullish(v.string()),
  images: ImagesSchema,
  items: v.nullish(v.object({ total: v.nullish(v.number()) })),
  tracks: v.nullish(v.object({ total: v.nullish(v.number()) })),
});

/** A simplified or full playlist object → ProviderPlaylist; `meId` decides `writable` (owned or collaborative). */
export function mapPlaylist(raw: unknown, meId: string | undefined): ProviderPlaylist | null {
  const parsed = v.safeParse(PlaylistSchema, raw);
  if (!parsed.success) return null;
  const p = parsed.output;
  const ownerId = p.owner?.id ?? undefined;
  const out: ProviderPlaylist = {
    provider: "spotify",
    id: p.id,
    name: p.name,
    writable: p.collaborative === true || (ownerId !== undefined && ownerId === meId),
  };
  // Spotify HTML-escapes descriptions ("friend&#x27;s", "&amp;").
  if (p.description) out.description = decodeEntities(p.description);
  if (p.owner && (p.owner.display_name || ownerId)) {
    out.owner = { name: p.owner.display_name || ownerId || "" };
    if (ownerId) out.owner.id = ownerId;
  }
  const total = p.items?.total ?? p.tracks?.total;
  if (total != null) out.trackCount = total;
  if (p.snapshot_id) out.snapshot = p.snapshot_id;
  const artUrl = largestImage(p.images);
  if (artUrl) out.artUrl = artUrl;
  return out;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return NAMED_ENTITIES[e.toLowerCase()] ?? m;
    const code =
      e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

const PagingSchema = v.object({
  items: v.array(v.unknown()),
  next: v.nullish(v.string()),
  total: v.nullish(v.number()),
});

/** Parses a paging object and maps each item, dropping the ones `map` returns null for. */
export function mapPage<T>(raw: unknown, map: (item: unknown) => T | null): Page<T> {
  const p = v.parse(PagingSchema, raw);
  const items: T[] = [];
  for (const it of p.items) {
    const mapped = map(it);
    if (mapped) items.push(mapped);
  }
  const page: Page<T> = { items, next: p.next ?? null };
  if (p.total != null) page.total = p.total;
  return page;
}

/** Epoch ms of an `added_at`; very old playlist rows have null or the Unix epoch, which mean "unknown". */
function addedAtMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** A PlaylistTrackObject → PlaylistEntry (`item`, falling back to the deprecated `track`). */
export function mapPlaylistEntry(raw: unknown, skip: SkipFn): PlaylistEntry | null {
  if (typeof raw !== "object" || raw === null) {
    skip("unavailable", {});
    return null;
  }
  const inner = "item" in raw ? raw.item : "track" in raw ? raw.track : null;
  if ("is_local" in raw && raw.is_local === true) {
    skip("local", describe(inner));
    return null;
  }
  const track = mapTrack(inner, skip);
  if (!track) return null;
  const entry: PlaylistEntry = { track };
  const addedAt = addedAtMs("added_at" in raw ? raw.added_at : undefined);
  if (addedAt !== undefined) entry.addedAt = addedAt;
  return entry;
}

/** A SavedTrackObject → LikedEntry. */
export function mapSavedTrack(raw: unknown, skip: SkipFn): LikedEntry | null {
  if (typeof raw !== "object" || raw === null) {
    skip("unavailable", {});
    return null;
  }
  const track = mapTrack("track" in raw ? raw.track : null, skip);
  if (!track) return null;
  const entry: LikedEntry = { track };
  const likedAt = addedAtMs("added_at" in raw ? raw.added_at : undefined);
  if (likedAt !== undefined) entry.likedAt = likedAt;
  return entry;
}
