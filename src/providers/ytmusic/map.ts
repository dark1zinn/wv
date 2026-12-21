/**
 * Pure mapping from youtubei.js YouTube Music nodes to provider types. Only `import type` from youtubei.js, so this
 * module never loads the library; nodes are told apart by their `type` string.
 *
 * youtubei.js 18 parses list items by page type and drops anything it doesn't expect (unlinked artists, the album
 * column of playlist rows, video channels), so artists/album/duration are read from the raw flex-column runs here.
 */
import type { Misc, YTMusic, YTNodes } from "youtubei.js";
import type {
  AlbumDetail,
  ProviderAlbum,
  ProviderArtist,
  ProviderArtistRef,
  ProviderTrack,
} from "../types.ts";

type ListItem = YTNodes.MusicResponsiveListItem;
type Run = Misc.TextRun | Misc.EmojiRun;

/** Unexpected page shape; the client reports it as a `parse` error. */
export class YtmShapeError extends Error {
  override readonly name = "YtmShapeError";
}

/** Called for each list item that can't be mapped; mapping continues with the next item. */
export type SkipFn = (reason: string, item: { id?: string; title?: string }) => void;

const SEPARATOR = " • ";
const DURATION_RE = /^\d+(?::[0-5]\d)+$/;
const YEAR_RE = /^[12]\d{3}$/;
/** Joiners between artist names inside one subtitle group. */
const JOINER_RE = /^\s*(?:,|&|and|x|×|feat\.?|ft\.?)?\s*$/i;
/** Leading item-type labels YTM puts in unfiltered/album/artist subtitles. */
const TYPE_LABELS: Record<string, true> = {
  Song: true,
  Video: true,
  Album: true,
  Single: true,
  EP: true,
  Artist: true,
  Playlist: true,
  Episode: true,
  Podcast: true,
  Profile: true,
};
const ALBUM_KINDS: Record<string, NonNullable<ProviderAlbum["kind"]>> = {
  Album: "album",
  Single: "single",
  EP: "ep",
};

/** "3:20" / "1:02:03" → ms; 0 when it isn't a duration. */
export function parseDurationMs(text: string): number {
  if (!DURATION_RE.test(text)) return 0;
  let s = 0;
  for (const part of text.split(":")) s = s * 60 + Number(part);
  return s * 1000;
}

function parseYear(text: string | undefined): number | undefined {
  return text && YEAR_RE.test(text.trim()) ? Number(text.trim()) : undefined;
}

/** Largest thumbnail by area. */
export function largestThumbnail(
  thumbs: readonly Misc.Thumbnail[] | undefined,
): string | undefined {
  let best: Misc.Thumbnail | undefined;
  for (const t of thumbs ?? [])
    if (!best || t.width * t.height > best.width * best.height) best = t;
  return best?.url;
}

function browseId(run: Run): string | undefined {
  const id: unknown = "endpoint" in run ? run.endpoint?.payload?.browseId : undefined;
  return typeof id === "string" ? id : undefined;
}

/** Splits subtitle runs on " • " into groups. */
function groups(runs: readonly Run[] | undefined): Run[][] {
  const out: Run[][] = [[]];
  for (const run of runs ?? []) {
    if (run.text === SEPARATOR) out.push([]);
    else out[out.length - 1]?.push(run);
  }
  return out.filter((g) => g.length > 0);
}

function groupText(g: Run[] | undefined): string {
  return g ? g.map((r) => r.text).join("") : "";
}

/** Drops a leading type label group ("Song", "Album", …); returns it separately. */
function splitLabel(gs: Run[][]): { label?: string; rest: Run[][] } {
  const first = groupText(gs[0]);
  return Object.hasOwn(TYPE_LABELS, first) ? { label: first, rest: gs.slice(1) } : { rest: gs };
}

function isArtistGroup(g: Run[]): boolean {
  if (g.length === 1 && DURATION_RE.test(g[0]?.text ?? "")) return false;
  return !g.some((r) => {
    const id = browseId(r);
    return id !== undefined && !id.startsWith("UC");
  });
}

/** Artist refs from one subtitle group: linked runs carry their channel id, joiner runs are dropped. */
function artistsFromGroup(g: Run[]): ProviderArtistRef[] {
  const out: ProviderArtistRef[] = [];
  for (const run of g) {
    if (JOINER_RE.test(run.text)) continue;
    const id = browseId(run);
    const name = run.text.trim();
    out.push(id?.startsWith("UC") ? { id, name } : { name });
  }
  return out;
}

function musicVideoType(item: ListItem): string | undefined {
  const run = item.flex_columns[0]?.title.runs?.[0];
  const fromTitle: unknown =
    run && "endpoint" in run
      ? run.endpoint?.payload?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
          ?.musicVideoType
      : undefined;
  if (typeof fromTitle === "string") return fromTitle;
  const fromItem: unknown =
    item.endpoint?.payload?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType;
  return typeof fromItem === "string" ? fromItem : undefined;
}

function videoId(item: ListItem): string | undefined {
  if (item.id) return item.id;
  const run = item.flex_columns[0]?.title.runs?.[0];
  const id: unknown = run && "endpoint" in run ? run.endpoint?.payload?.videoId : undefined;
  return typeof id === "string" ? id : undefined;
}

function isExplicit(badges: readonly object[] | undefined): boolean {
  return (badges ?? []).some((b) => "icon_type" in b && b.icon_type === "MUSIC_EXPLICIT_BADGE");
}

export interface TrackContext {
  /** Used when the row names no artist (album pages, artist top songs). */
  artists?: ProviderArtistRef[];
  /** Album the rows belong to (album pages). */
  album?: NonNullable<ProviderTrack["album"]>;
  /** Used when the row has no thumbnail. */
  artUrl?: string;
}

/**
 * A song/video row (search results, album tracks, playlist rows). Null when it isn't a playable track or lacks an
 * id, title, artist or duration.
 */
export function mapListTrack(
  item: ListItem,
  ctx: TrackContext = {},
  skip?: SkipFn,
): ProviderTrack | null {
  const id = videoId(item);
  const title = item.title ?? item.flex_columns[0]?.title.toString();
  if (!id || !title) {
    skip?.("no video id or title", { id, title });
    return null;
  }
  const subtitle = splitLabel(groups(item.flex_columns[1]?.title.runs)).rest;
  const first = subtitle[0];
  let artists = first && isArtistGroup(first) ? artistsFromGroup(first) : [];
  if (artists.length === 0) artists = ctx.artists ?? [];
  if (artists.length === 0) {
    skip?.("no artists", { id, title });
    return null;
  }

  let durationMs = 0;
  let album: ProviderTrack["album"] = ctx.album;
  for (const col of [...item.flex_columns.slice(1), ...item.fixed_columns]) {
    for (const run of col.title.runs ?? []) {
      const ms = parseDurationMs(run.text);
      if (ms > 0) durationMs = ms;
      const bid = browseId(run);
      if (!album && bid?.startsWith("MPR")) album = { id: bid, name: run.text };
    }
  }
  if (durationMs <= 0) {
    skip?.("no duration", { id, title });
    return null;
  }

  const track: ProviderTrack = {
    provider: "ytmusic",
    id,
    title,
    artists,
    durationMs,
    kind: musicVideoType(item) === "MUSIC_VIDEO_TYPE_ATV" ? "song" : "video",
  };
  if (album) {
    const trackNo = Number(item.index?.toString());
    track.album = ctx.album && trackNo > 0 ? { ...album, trackNo } : album;
  }
  const artUrl = largestThumbnail(item.thumbnail?.contents) ?? ctx.artUrl;
  if (artUrl) track.artUrl = artUrl;
  if (isExplicit(item.badges)) track.explicit = true;
  return track;
}

/** An album row from album search. */
export function mapAlbumItem(item: ListItem, skip?: SkipFn): ProviderAlbum | null {
  const id = item.id;
  const title = item.title ?? item.flex_columns[0]?.title.toString();
  if (item.item_type !== "album" || !id || !title) {
    skip?.("not an album row", { id, title });
    return null;
  }
  const { label, rest } = splitLabel(groups(item.flex_columns[1]?.title.runs));
  const artistGroup = rest.find((g) => !(g.length === 1 && YEAR_RE.test(g[0]?.text ?? "")));
  const album: ProviderAlbum = {
    provider: "ytmusic",
    id,
    title,
    artists: artistGroup ? artistsFromGroup(artistGroup) : [],
  };
  const year = parseYear(item.year ?? rest.map(groupText).find((t) => YEAR_RE.test(t)));
  if (year) album.year = year;
  const kind = label ? ALBUM_KINDS[label] : undefined;
  if (kind) album.kind = kind;
  const artUrl = largestThumbnail(item.thumbnail?.contents);
  if (artUrl) album.artUrl = artUrl;
  return album;
}

/** An artist row from artist search. */
export function mapArtistItem(item: ListItem, skip?: SkipFn): ProviderArtist | null {
  const id = item.id;
  const name = item.name ?? item.flex_columns[0]?.title.toString();
  if (item.item_type !== "artist" || !id?.startsWith("UC") || !name) {
    skip?.("not an artist row", { id, title: name });
    return null;
  }
  const artist: ProviderArtist = { provider: "ytmusic", id, name };
  const artUrl = largestThumbnail(item.thumbnail?.contents);
  if (artUrl) artist.artUrl = artUrl;
  return artist;
}

/** Rows of a search response's result shelf (filtered searches have one `MusicShelf`). */
export function searchShelfItems(search: YTMusic.Search): ListItem[] {
  const out: ListItem[] = [];
  for (const node of search.contents ?? []) {
    if (node.type !== "MusicShelf") continue;
    for (const item of (node as YTNodes.MusicShelf).contents)
      if (item.type === "MusicResponsiveListItem") out.push(item);
  }
  return out;
}

/** An album page (`music.getAlbum` / browse `MPREb_…`). Tracks lacking per-row artists get the album artists. */
export function mapAlbumPage(id: string, page: YTMusic.Album, skip?: SkipFn): AlbumDetail {
  const header = page.header;
  if (!header) throw new YtmShapeError(`album ${id}: no header`);
  const title = header.title.toString();
  if (!title) throw new YtmShapeError(`album ${id}: no title`);

  let artists: ProviderArtistRef[];
  let label: string | undefined;
  let yearText: string | undefined;
  let artUrl: string | undefined;
  if (header.type === "MusicResponsiveHeader") {
    const h = header as YTNodes.MusicResponsiveHeader;
    artists = groups(h.strapline_text_one?.runs).flatMap(artistsFromGroup);
    const sub = groups(h.subtitle?.runs).map(groupText);
    label = sub[0];
    yearText = sub.find((t) => YEAR_RE.test(t));
    artUrl = largestThumbnail(h.thumbnail?.contents);
  } else {
    const h = header as YTNodes.MusicDetailHeader;
    artists = h.author ? [{ id: h.author.channel_id, name: h.author.name }] : [];
    label = groupText(groups(h.subtitle?.runs)[0]);
    yearText = h.year;
    artUrl = largestThumbnail(h.thumbnails);
  }
  if (artists.length === 0) throw new YtmShapeError(`album ${id}: no artists`);

  const detail: AlbumDetail = { provider: "ytmusic", id, title, artists, tracks: [] };
  const year = parseYear(yearText);
  if (year) detail.year = year;
  const kind = label ? ALBUM_KINDS[label] : undefined;
  if (kind) detail.kind = kind;
  if (artUrl) detail.artUrl = artUrl;

  const album: NonNullable<ProviderTrack["album"]> = { id, name: title };
  if (year) album.year = year;
  if (artUrl) album.artUrl = artUrl;
  const ctx: TrackContext = { artists, album, artUrl };
  for (const row of page.contents) {
    const track = mapListTrack(row, ctx, skip);
    if (track) detail.tracks.push(track);
  }
  return detail;
}

/** The album's audio playlist (`OLAK5uy_…`), from the page's canonical URL. */
export function albumPlaylistId(page: YTMusic.Album): string | undefined {
  if (!page.url) return undefined;
  return new URL(page.url).searchParams.get("list") ?? undefined;
}

/**
 * Logged out, album pages list a track's official-video counterpart (OMV) instead of its audio track (ATV) whenever one
 * exists, sometimes the same video for several tracks. The album's audio playlist has the ATV ids in the same order;
 * take id and kind from it for every row whose title matches.
 */
export function withAudioIds(detail: AlbumDetail, audio: ProviderTrack[]): AlbumDetail {
  if (audio.length !== detail.tracks.length) return detail;
  const tracks = detail.tracks.map((t, i) => {
    const a = audio[i];
    return a && a.title === t.title && a.kind === "song" ? { ...t, id: a.id, kind: a.kind } : t;
  });
  return { ...detail, tracks };
}

export interface ArtistPage {
  artist: ProviderArtist;
  /** Browse id of the full "Top songs" playlist (`VL…`), when the shelf links one. */
  topSongsBrowseId?: string;
  /** The shelf's own rows; they usually lack durations, so only timed rows survive. */
  shelfTracks: ProviderTrack[];
}

/** An artist page (`music.getArtist` / browse `UC…`). */
export function mapArtistPage(id: string, page: YTMusic.Artist): ArtistPage {
  const header = page.header;
  if (!header) throw new YtmShapeError(`artist ${id}: no header`);
  const name = header.title?.toString();
  if (!name) throw new YtmShapeError(`artist ${id}: no name`);
  const artist: ProviderArtist = { provider: "ytmusic", id, name };
  const artUrl =
    header.type === "MusicImmersiveHeader"
      ? largestThumbnail((header as YTNodes.MusicImmersiveHeader).thumbnail?.contents)
      : header.type === "MusicVisualHeader"
        ? largestThumbnail((header as YTNodes.MusicVisualHeader).thumbnail)
        : undefined;
  if (artUrl) artist.artUrl = artUrl;

  const shelf = page.sections.find((s) => s.type === "MusicShelf") as
    YTNodes.MusicShelf | undefined;
  const result: ArtistPage = { artist, shelfTracks: [] };
  if (!shelf) return result;
  const bid: unknown = shelf.endpoint?.payload?.browseId;
  if (typeof bid === "string" && bid.startsWith("VL")) result.topSongsBrowseId = bid;
  const ctx: TrackContext = { artists: [{ id, name }] };
  for (const row of shelf.contents) {
    // Rows without a duration are expected here; the playlist fills them in, so don't report them.
    const track = mapListTrack(row, ctx);
    if (track) result.shelfTracks.push(track);
  }
  return result;
}

/** Rows of a playlist page (artist "Top songs"). */
export function mapPlaylistTracks(
  page: YTMusic.Playlist,
  ctx: TrackContext,
  skip?: SkipFn,
): ProviderTrack[] {
  const out: ProviderTrack[] = [];
  for (const row of page.items) {
    if (row.type !== "MusicResponsiveListItem") continue;
    const track = mapListTrack(row as ListItem, ctx, skip);
    if (track) out.push(track);
  }
  return out;
}

/** The "now playing" entry of a watch-next queue (`/next` for one video id). */
export function mapPanelVideo(v: YTNodes.PlaylistPanelVideo): ProviderTrack | null {
  const durationMs = v.duration.seconds * 1000;
  const title = v.title.toString();
  if (!v.video_id || !title || !(durationMs > 0)) return null;
  const linked: ProviderArtistRef[] = (v.artists ?? []).map((a) =>
    a.channel_id ? { id: a.channel_id, name: a.name } : { name: a.name },
  );
  const artists = linked.length > 0 ? linked : v.author ? [{ name: v.author }] : [];
  if (artists.length === 0) return null;
  const type: unknown =
    v.endpoint?.payload?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType;
  const track: ProviderTrack = {
    provider: "ytmusic",
    id: v.video_id,
    title,
    artists,
    durationMs,
    kind: type === "MUSIC_VIDEO_TYPE_ATV" ? "song" : "video",
  };
  if (v.album) {
    track.album = v.album.id ? { id: v.album.id, name: v.album.name } : { name: v.album.name };
    const year = parseYear(v.album.year);
    if (year) track.album.year = year;
  }
  const artUrl = largestThumbnail(v.thumbnail);
  if (artUrl) track.artUrl = artUrl;
  if (isExplicit(v.badges)) track.explicit = true;
  return track;
}
