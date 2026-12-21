/**
 * Pure mapping from spotify-web GraphQL `data` objects to provider types. Every node is checked with a loose valibot
 * schema and told apart by `__typename`; list items that don't map (episodes, local files, unplayable or unknown
 * types) go to the `skip` callback and mapping continues. Field paths follow what the web player itself reads.
 */
import * as v from "valibot";
import type {
  AccountInfo,
  LikedEntry,
  Page,
  PlaylistEntry,
  ProviderArtistRef,
  ProviderPlaylist,
  ProviderTrack,
} from "../types.ts";

/** Unexpected response shape; the provider reports it as a `parse` error. */
export class SpotifyShapeError extends Error {
  override readonly name = "SpotifyShapeError";
}

/** Called for each list item that can't be mapped; mapping continues with the next item. */
export type SkipFn = (reason: string, item: { uri?: string; type?: string }) => void;

const str = v.string();
const num = v.number();

const Image = v.looseObject({ url: str, width: v.nullish(num), height: v.nullish(num) });
const ImageSet = v.looseObject({ sources: v.array(Image) });
const ArtistRef = v.looseObject({ uri: str, profile: v.looseObject({ name: str }) });
const ArtistList = v.looseObject({ items: v.array(ArtistRef) });
const Duration = v.looseObject({ totalMilliseconds: num });
const Album = v.looseObject({
  uri: str,
  name: str,
  coverArt: v.nullish(ImageSet),
  date: v.nullish(v.looseObject({ isoString: v.nullish(str), year: v.nullish(num) })),
});
/**
 * A `Track` node: playlist items carry `trackDuration`, liked tracks and `getTrack` carry `duration`. Liked tracks
 * have no `uri` in the node; their wrapper's `_uri` names them.
 */
const Track = v.looseObject({
  __typename: v.literal("Track"),
  uri: v.nullish(str),
  name: str,
  duration: v.nullish(Duration),
  trackDuration: v.nullish(Duration),
  artists: v.nullish(ArtistList),
  firstArtist: v.nullish(ArtistList),
  otherArtists: v.nullish(ArtistList),
  albumOfTrack: v.nullish(Album),
  discNumber: v.nullish(num),
  trackNumber: v.nullish(num),
  contentRating: v.nullish(v.looseObject({ label: v.nullish(str) })),
  playability: v.nullish(v.looseObject({ playable: v.nullish(v.boolean()) })),
});
const Typed = v.looseObject({ __typename: str });
const IsoDate = v.looseObject({ isoString: v.nullish(str) });
const PagingInfo = v.looseObject({ offset: v.nullish(num) });

const Playlist = v.looseObject({
  __typename: v.literal("Playlist"),
  uri: str,
  name: str,
  description: v.nullish(str),
  revisionId: v.nullish(str),
  ownerV2: v.nullish(
    v.looseObject({
      data: v.nullish(
        v.looseObject({ __typename: str, username: v.nullish(str), name: v.nullish(str) }),
      ),
    }),
  ),
  images: v.nullish(v.looseObject({ items: v.array(ImageSet) })),
  currentUserCapabilities: v.nullish(v.looseObject({ canEditItems: v.nullish(v.boolean()) })),
  basePermission: v.nullish(str),
  content: v.nullish(v.looseObject({ totalCount: v.nullish(num) })),
});
type PlaylistNode = v.InferOutput<typeof Playlist>;

const Profile = v.looseObject({
  data: v.looseObject({
    me: v.looseObject({
      profile: v.looseObject({ username: str, name: v.nullish(str), uri: v.nullish(str) }),
    }),
  }),
});

const LibraryPage = v.looseObject({
  data: v.looseObject({
    me: v.looseObject({
      libraryV3: v.looseObject({
        __typename: str,
        message: v.nullish(str),
        items: v.nullish(v.array(v.unknown())),
        pagingInfo: v.nullish(PagingInfo),
        totalCount: v.nullish(num),
      }),
    }),
  }),
});
const LibraryItem = v.looseObject({
  item: v.looseObject({ __typename: str, _uri: v.nullish(str), data: v.nullish(v.unknown()) }),
});

const PlaylistResponse = v.looseObject({
  data: v.looseObject({ playlistV2: v.looseObject({ __typename: str, message: v.nullish(str) }) }),
});
const PlaylistContent = v.looseObject({
  __typename: v.literal("PlaylistItemsPage"),
  items: v.array(v.unknown()),
  pagingInfo: v.nullish(PagingInfo),
  totalCount: v.nullish(num),
});
const PlaylistItem = v.looseObject({
  uid: v.nullish(str),
  addedAt: v.nullish(IsoDate),
  itemV2: v.looseObject({ __typename: str, _uri: v.nullish(str), data: v.nullish(v.unknown()) }),
});

const LikedPage = v.looseObject({
  data: v.looseObject({
    me: v.looseObject({
      library: v.looseObject({
        tracks: v.looseObject({
          __typename: v.literal("UserLibraryTrackPage"),
          items: v.array(v.unknown()),
          pagingInfo: v.nullish(PagingInfo),
          totalCount: v.nullish(num),
        }),
      }),
    }),
  }),
});
const LikedItem = v.looseObject({
  addedAt: v.nullish(IsoDate),
  track: v.looseObject({ _uri: v.nullish(str), data: v.nullish(v.unknown()) }),
});

const TrackUnion = v.looseObject({
  data: v.looseObject({ trackUnion: v.looseObject({ __typename: str }) }),
});

const SearchTracks = v.looseObject({
  data: v.looseObject({
    searchV2: v.looseObject({
      tracksV2: v.looseObject({ items: v.array(v.unknown()) }),
    }),
  }),
});
const SearchItem = v.looseObject({
  item: v.looseObject({ __typename: str, _uri: v.nullish(str), data: v.nullish(v.unknown()) }),
});
const MediaType = v.looseObject({ uri: v.nullish(str), trackMediaType: v.nullish(str) });

/** A mutation's payload node: a `…Payload`/`…Response` on success, a `GenericError` (or other error type) otherwise. */
const MutationPayload = v.looseObject({ __typename: str, message: v.nullish(str) });

const CreatedPlaylist = v.looseObject({ uri: str });
const AnyObject = v.record(str, v.unknown());

function parseData<S extends v.GenericSchema>(
  schema: S,
  data: unknown,
  what: string,
): v.InferOutput<S> {
  const r = v.safeParse(schema, { data });
  if (!r.success)
    throw new SpotifyShapeError(`unexpected ${what} response: ${v.summarize(r.issues)}`);
  return r.output;
}

/** The id part of `spotify:<kind>:<id>`, or undefined when `uri` isn't that kind. */
export function uriId(uri: string | null | undefined, kind: string): string | undefined {
  const prefix = `spotify:${kind}:`;
  return uri?.startsWith(prefix) && uri.length > prefix.length
    ? uri.slice(prefix.length)
    : undefined;
}

function largestImage(set: v.InferOutput<typeof ImageSet> | null | undefined): string | undefined {
  let best: v.InferOutput<typeof Image> | undefined;
  for (const img of set?.sources ?? [])
    if (!best || (img.width ?? 0) * (img.height ?? 0) > (best.width ?? 0) * (best.height ?? 0))
      best = img;
  return best?.url;
}

function artistRefs(
  ...lists: (v.InferOutput<typeof ArtistList> | null | undefined)[]
): ProviderArtistRef[] {
  const out: ProviderArtistRef[] = [];
  for (const list of lists)
    for (const a of list?.items ?? []) {
      const id = uriId(a.uri, "artist");
      out.push(id ? { id, name: a.profile.name } : { name: a.profile.name });
    }
  return out;
}

function year(date: v.InferOutput<typeof Album>["date"]): number | undefined {
  if (typeof date?.year === "number") return date.year;
  const y = Number(date?.isoString?.slice(0, 4));
  return Number.isInteger(y) && y > 0 ? y : undefined;
}

function epochMs(d: v.InferOutput<typeof IsoDate> | null | undefined): number | undefined {
  const ms = d?.isoString ? Date.parse(d.isoString) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * A `Track` node from any operation, or null (with a `skip` call) when it isn't a Spotify track. Tracks Spotify
 * won't play here (region locks) are kept: wv plays them from another source.
 * `wrapperUri` is the enclosing wrapper's `_uri`, used when the node itself has no `uri`.
 */
export function mapTrack(node: unknown, skip: SkipFn, wrapperUri?: string): ProviderTrack | null {
  const typed = v.safeParse(Typed, node);
  const type = typed.success ? typed.output.__typename : undefined;
  if (type !== "Track") {
    skip("not a track", { uri: wrapperUri, type });
    return null;
  }
  const r = v.safeParse(Track, node);
  if (!r.success) {
    skip(`malformed track: ${v.summarize(r.issues)}`, { uri: wrapperUri, type });
    return null;
  }
  const t = r.output;
  const uri = t.uri ?? wrapperUri;
  const id = uriId(uri, "track");
  const durationMs = (t.duration ?? t.trackDuration)?.totalMilliseconds ?? 0;
  if (!id) {
    skip("not a Spotify track uri", { uri, type });
    return null;
  }
  if (!(durationMs > 0)) {
    skip("no duration", { uri, type });
    return null;
  }

  const track: ProviderTrack = {
    provider: "spotify",
    id,
    title: t.name,
    artists: artistRefs(t.artists, t.firstArtist, t.otherArtists),
    durationMs,
  };
  const al = t.albumOfTrack;
  if (al) {
    const album: NonNullable<ProviderTrack["album"]> = { name: al.name };
    const albumId = uriId(al.uri, "album");
    const artUrl = largestImage(al.coverArt);
    const albumYear = year(al.date);
    if (albumId) album.id = albumId;
    if (artUrl) {
      album.artUrl = artUrl;
      track.artUrl = artUrl;
    }
    if (albumYear) album.year = albumYear;
    if (t.trackNumber) album.trackNo = t.trackNumber;
    if (t.discNumber) album.discNo = t.discNumber;
    track.album = album;
  }
  if (t.contentRating?.label) track.explicit = t.contentRating.label === "EXPLICIT";
  return track;
}

/** `getTrack` → the track, or null when Spotify has no such (playable) track. */
export function mapTrackUnion(data: unknown, skip: SkipFn): ProviderTrack | null {
  const node = parseData(TrackUnion, data, "getTrack").data.trackUnion;
  return node.__typename === "Track" ? mapTrack(node, skip) : null;
}

/** `searchTracks` → tracks in Spotify's relevance order; music videos and non-tracks are skipped. */
export function mapSearchTracks(data: unknown, skip: SkipFn): ProviderTrack[] {
  const items = parseData(SearchTracks, data, "searchTracks").data.searchV2.tracksV2.items;
  const out: ProviderTrack[] = [];
  for (const raw of items) {
    const r = v.safeParse(SearchItem, raw);
    if (!r.success) {
      skip("malformed search item", {});
      continue;
    }
    const { item } = r.output;
    const uri = item._uri ?? undefined;
    if (item.__typename !== "TrackResponseWrapper") {
      skip("not a track", { uri, type: item.__typename });
      continue;
    }
    const media = v.safeParse(MediaType, item.data);
    if (media.success && media.output.trackMediaType === "VIDEO") {
      skip("music video", { uri: media.output.uri ?? uri, type: "Track" });
      continue;
    }
    const track = mapTrack(item.data, skip, uri);
    if (track) out.push(track);
  }
  return out;
}

/**
 * A mutation's `data` → null when `data[field]` is a success payload, or the error message Spotify returned in its
 * place (e.g. a `GenericError` "… upstream status: 403").
 */
export function mutationError(data: unknown, field: string, op: string): string | null {
  const r = v.safeParse(MutationPayload, v.is(AnyObject, data) ? data[field] : null);
  if (!r.success) throw new SpotifyShapeError(`unexpected ${op} response: no ${field} payload`);
  const { __typename, message } = r.output;
  if (/(?:Payload|Response)$/.test(__typename)) return null;
  return message ? `${__typename}: ${message}` : __typename;
}

/** The spclient `POST /playlist` response → the new playlist's base-62 id. */
export function mapCreatedPlaylist(body: unknown): string {
  const r = v.safeParse(CreatedPlaylist, body);
  const id = r.success ? uriId(r.output.uri, "playlist") : undefined;
  if (!id) throw new SpotifyShapeError("unexpected create playlist response: no playlist uri");
  return id;
}

/** `profileAttributes` → the logged-in account (id = the Spotify username/user id). */
export function mapAccount(data: unknown): AccountInfo {
  const p = parseData(Profile, data, "profileAttributes").data.me.profile;
  return { id: p.username, name: p.name || p.username };
}

/** A `Playlist` node → playlist metadata; `me` (the logged-in username) decides `writable` for owned lists. */
function mapPlaylistNode(p: PlaylistNode, me: string | undefined): ProviderPlaylist | null {
  const id = uriId(p.uri, "playlist");
  if (!id) return null;
  const owner = p.ownerV2?.data;
  const ownerName = owner?.__typename === "User" ? owner.username : undefined;
  const out: ProviderPlaylist = {
    provider: "spotify",
    id,
    name: p.name,
    writable:
      p.currentUserCapabilities?.canEditItems === true ||
      p.basePermission === "CONTRIBUTOR" ||
      (me !== undefined && ownerName === me),
  };
  if (p.description) out.description = p.description;
  if (owner?.__typename === "User" && (owner.name || owner.username)) {
    const name = owner.name || owner.username || "";
    out.owner = owner.username ? { id: owner.username, name } : { name };
  }
  if (typeof p.content?.totalCount === "number") out.trackCount = p.content.totalCount;
  if (p.revisionId) out.snapshot = p.revisionId;
  const artUrl = largestImage(p.images?.items[0]);
  if (artUrl) out.artUrl = artUrl;
  return out;
}

/** A page of mapped `items` out of `count` raw ones at `offset`; the cursor is the next raw offset. */
function page<T>(
  items: T[],
  offset: number,
  count: number,
  total: number | null | undefined,
): Page<T> {
  const more = count > 0 && typeof total === "number" && offset + count < total;
  const out: Page<T> = { items, next: more ? String(offset + count) : null };
  if (typeof total === "number") out.total = total;
  return out;
}

/** `libraryV3` (filter "Playlists") → the library's playlists; folders and other items are skipped. */
export function mapLibraryPage(
  data: unknown,
  me: string | undefined,
  offset: number,
  skip: SkipFn,
): Page<ProviderPlaylist> {
  const lib = parseData(LibraryPage, data, "libraryV3").data.me.libraryV3;
  if (lib.__typename !== "LibraryPage")
    throw new SpotifyShapeError(
      `libraryV3 returned ${lib.__typename}${lib.message ? `: ${lib.message}` : ""}`,
    );
  const raw = lib.items ?? [];
  const items: ProviderPlaylist[] = [];
  for (const entry of raw) {
    const r = v.safeParse(LibraryItem, entry);
    if (!r.success) {
      skip("malformed library item", {});
      continue;
    }
    const { item } = r.output;
    const uri = item._uri ?? undefined;
    if (item.__typename !== "PlaylistResponseWrapper") {
      skip("not a playlist", { uri, type: item.__typename });
      continue;
    }
    const p = v.safeParse(Playlist, item.data);
    const mapped = p.success ? mapPlaylistNode(p.output, me) : null;
    if (mapped) items.push(mapped);
    else skip("unavailable playlist", { uri, type: item.__typename });
  }
  return page(items, lib.pagingInfo?.offset ?? offset, raw.length, lib.totalCount);
}

function playlistNode(data: unknown): PlaylistNode | null {
  const node = parseData(PlaylistResponse, data, "fetchPlaylist").data.playlistV2;
  if (node.__typename === "NotFound" || node.__typename === "GenericError") return null;
  const p = v.safeParse(Playlist, node);
  if (!p.success)
    throw new SpotifyShapeError(
      `fetchPlaylist returned ${node.__typename}${node.message ? `: ${node.message}` : ""}`,
    );
  return p.output;
}

/** `fetchPlaylist` → playlist metadata, or null when it's gone or not visible to this account. */
export function mapPlaylist(data: unknown, me: string | undefined): ProviderPlaylist | null {
  const node = playlistNode(data);
  return node ? mapPlaylistNode(node, me) : null;
}

/** `fetchPlaylist` → one page of items in playlist order; null when the playlist is gone. */
export function mapPlaylistItems(
  data: unknown,
  offset: number,
  skip: SkipFn,
): Page<PlaylistEntry> | null {
  const node = playlistNode(data);
  if (!node) return null;
  const c = v.safeParse(PlaylistContent, node.content);
  if (!c.success) throw new SpotifyShapeError("fetchPlaylist has no item page");
  const items: PlaylistEntry[] = [];
  for (const raw of c.output.items) {
    const r = v.safeParse(PlaylistItem, raw);
    if (!r.success) {
      skip("malformed playlist item", {});
      continue;
    }
    const { itemV2, uid, addedAt } = r.output;
    if (itemV2.__typename !== "TrackResponseWrapper") {
      skip("not a track", { uri: itemV2._uri ?? undefined, type: itemV2.__typename });
      continue;
    }
    const track = mapTrack(itemV2.data, skip, itemV2._uri ?? undefined);
    if (!track) continue;
    const entry: PlaylistEntry = { track };
    const at = epochMs(addedAt);
    if (at !== undefined) entry.addedAt = at;
    if (uid) entry.itemId = uid;
    items.push(entry);
  }
  return page(
    items,
    c.output.pagingInfo?.offset ?? offset,
    c.output.items.length,
    c.output.totalCount,
  );
}

/** `fetchLibraryTracks` → one page of liked tracks, most recently liked first. */
export function mapLikedPage(data: unknown, offset: number, skip: SkipFn): Page<LikedEntry> {
  const tracks = parseData(LikedPage, data, "fetchLibraryTracks").data.me.library.tracks;
  const items: LikedEntry[] = [];
  for (const raw of tracks.items) {
    const r = v.safeParse(LikedItem, raw);
    if (!r.success) {
      skip("malformed liked item", {});
      continue;
    }
    const track = mapTrack(r.output.track.data, skip, r.output.track._uri ?? undefined);
    if (!track) continue;
    const entry: LikedEntry = { track };
    const at = epochMs(r.output.addedAt);
    if (at !== undefined) entry.likedAt = at;
    items.push(entry);
  }
  return page(items, tracks.pagingInfo?.offset ?? offset, tracks.items.length, tracks.totalCount);
}
