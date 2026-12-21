/**
 * Pure mapping from youtubei.js YouTube Music nodes to provider types. Only `import type` from youtubei.js, so this
 * module never loads the library; nodes are told apart by their `type` string.
 *
 * youtubei.js 18 parses list items by page type and drops anything it doesn't expect (unlinked artists, the album
 * column of playlist rows, video channels), so artists/album/duration are read from the raw flex-column runs here.
 */
import * as v from "valibot";
import type { Misc, YTMusic, YTNodes } from "youtubei.js";
import type {
  AccountInfo,
  AlbumDetail,
  PlaylistEntry,
  ProviderAlbum,
  ProviderArtist,
  ProviderArtistRef,
  ProviderPlaylist,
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

interface Thumb {
  url: string;
  width: number;
  height: number;
}

/** Largest thumbnail by area. */
export function largestThumbnail(thumbs: readonly Thumb[] | undefined): string | undefined {
  let best: Thumb | undefined;
  for (const t of thumbs ?? [])
    if (!best || t.width * t.height > best.width * best.height) best = t;
  return best?.url;
}

function browseId(run: Run): string | undefined {
  const id: unknown = "endpoint" in run ? run.endpoint?.payload?.browseId : undefined;
  return typeof id === "string" ? id : undefined;
}

/** Splits subtitle runs on " • " into groups. */
function groups<R extends { text: string }>(runs: readonly R[] | undefined): R[][] {
  const out: R[][] = [[]];
  for (const run of runs ?? []) {
    if (run.text === SEPARATOR) out.push([]);
    else out[out.length - 1]?.push(run);
  }
  return out.filter((g) => g.length > 0);
}

function groupText(g: readonly { text: string }[] | undefined): string {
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

// ---- Logged-in library (raw InnerTube JSON) ----
// youtubei.js 18 drops what library sync needs (`playlistSetVideoId`, the greyed-out display policy, ownership), so
// library pages are read from the raw browse JSON here; playlist rows still go through `MusicResponsiveListItem`.

const BrowseEndpoint = v.object({
  browseEndpoint: v.optional(
    v.object({
      browseId: v.string(),
      browseEndpointContextSupportedConfigs: v.optional(
        v.object({
          browseEndpointContextMusicConfig: v.optional(
            v.object({ pageType: v.optional(v.string()) }),
          ),
        }),
      ),
    }),
  ),
});
const TextRun = v.object({ text: v.string(), navigationEndpoint: v.optional(BrowseEndpoint) });
const RawText = v.object({ runs: v.optional(v.array(TextRun), []) });
type RawRun = v.InferOutput<typeof TextRun>;
const RawThumbnail = v.object({
  musicThumbnailRenderer: v.optional(
    v.object({
      thumbnail: v.optional(
        v.object({
          thumbnails: v.optional(
            v.array(
              v.object({
                url: v.string(),
                width: v.optional(v.number(), 0),
                height: v.optional(v.number(), 0),
              }),
            ),
            [],
          ),
        }),
      ),
    }),
  ),
});

const SignedInState = v.object({
  responseContext: v.optional(
    v.object({
      serviceTrackingParams: v.optional(
        v.array(
          v.object({
            params: v.optional(v.array(v.object({ key: v.string(), value: v.string() })), []),
          }),
        ),
        [],
      ),
    }),
  ),
});

/** InnerTube says the request was served signed out (`logged_in=0` in the response context). */
export function isSignedOut(data: unknown): boolean {
  const r = v.safeParse(SignedInState, data);
  if (!r.success) return false;
  for (const service of r.output.responseContext?.serviceTrackingParams ?? [])
    for (const p of service.params) if (p.key === "logged_in" && p.value === "0") return true;
  return false;
}

const CompactLink = v.object({
  compactLinkRenderer: v.optional(
    v.object({
      icon: v.optional(v.object({ iconType: v.string() })),
      navigationEndpoint: v.optional(BrowseEndpoint),
    }),
  ),
});
const AccountMenu = v.object({
  actions: v.array(
    v.object({
      openPopupAction: v.object({
        popup: v.object({
          multiPageMenuRenderer: v.object({
            header: v.optional(
              v.object({
                activeAccountHeaderRenderer: v.optional(
                  v.object({ accountName: RawText, channelHandle: v.optional(RawText) }),
                ),
              }),
            ),
            sections: v.optional(
              v.array(
                v.object({
                  multiPageMenuSectionRenderer: v.optional(
                    v.object({ items: v.optional(v.array(CompactLink), []) }),
                  ),
                }),
              ),
              [],
            ),
          }),
        }),
      }),
    }),
  ),
});

function runsText(t: { runs: RawRun[] } | undefined): string {
  return (t?.runs ?? []).map((r) => r.text).join("");
}

function runBrowseId(r: RawRun): string | undefined {
  return r.navigationEndpoint?.browseEndpoint?.browseId;
}

/**
 * The account menu (`account/account_menu`): name, channel id (or handle) and, when YTM offers the Premium upsell,
 * `premium: false`. Null when the menu has no active account (signed out).
 */
export function mapAccountMenu(data: unknown): AccountInfo | null {
  const r = v.safeParse(AccountMenu, data);
  if (!r.success) throw new YtmShapeError("account menu: unexpected shape");
  const menu = r.output.actions[0]?.openPopupAction.popup.multiPageMenuRenderer;
  const active = menu?.header?.activeAccountHeaderRenderer;
  const name = runsText(active?.accountName).trim();
  if (!menu || !active || !name) return null;
  const links = menu.sections.flatMap((s) => s.multiPageMenuSectionRenderer?.items ?? []);
  const account: AccountInfo = { name };
  let channelId: string | undefined;
  for (const link of links) {
    const l = link.compactLinkRenderer;
    const target = l?.navigationEndpoint?.browseEndpoint?.browseId;
    if (l?.icon?.iconType === "ACCOUNT_BOX" && target?.startsWith("UC")) channelId = target;
    if (l?.icon?.iconType === "UNLIMITED" && target === "SPunlimited") account.premium = false;
  }
  const id = channelId ?? (runsText(active.channelHandle).trim() || undefined);
  if (id) account.id = id;
  return account;
}

const PLAYLIST_COUNT_RE = /^([\d,]+)\s+(?:tracks?|songs?|videos?|episodes?)$/;

/** "141 tracks" / "1,234 songs" among subtitle groups → 141 / 1234. */
function countFrom(runs: readonly RawRun[]): number | undefined {
  for (const g of groups(runs)) {
    const m = PLAYLIST_COUNT_RE.exec(groupText(g).trim());
    if (m?.[1]) return Number(m[1].replaceAll(",", ""));
  }
  return undefined;
}

function largestRaw(t: v.InferOutput<typeof RawThumbnail> | undefined): string | undefined {
  return largestThumbnail(t?.musicThumbnailRenderer?.thumbnail?.thumbnails);
}

/** Liked Music; read through `likedTracks`, never listed as a library playlist. */
export const LIKED_PLAYLIST_ID = "LM";

const RawRows = v.optional(v.array(v.unknown()));
const RawList = v.object({
  items: RawRows,
  contents: RawRows,
  continuations: v.optional(
    v.array(v.object({ nextContinuationData: v.optional(v.object({ continuation: v.string() })) })),
  ),
});
const ContinuationItem = v.object({
  continuationItemRenderer: v.object({
    continuationEndpoint: v.object({ continuationCommand: v.object({ token: v.string() }) }),
  }),
});

const ResponsiveHeader = v.object({
  title: v.optional(RawText),
  subtitle: v.optional(RawText),
  secondSubtitle: v.optional(RawText),
  straplineTextOne: v.optional(RawText),
  thumbnail: v.optional(RawThumbnail),
  description: v.optional(
    v.object({
      musicDescriptionShelfRenderer: v.optional(v.object({ description: v.optional(RawText) })),
    }),
  ),
  facepile: v.optional(
    v.object({
      avatarStackViewModel: v.optional(
        v.object({
          text: v.optional(v.object({ content: v.string() })),
          rendererContext: v.optional(
            v.object({
              commandContext: v.optional(
                v.object({
                  onTap: v.optional(v.object({ innertubeCommand: v.optional(BrowseEndpoint) })),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});
type ResponsiveHeader = v.InferOutput<typeof ResponsiveHeader>;

const Section = v.object({
  gridRenderer: v.optional(RawList),
  musicPlaylistShelfRenderer: v.optional(RawList),
  musicResponsiveHeaderRenderer: v.optional(ResponsiveHeader),
  musicEditablePlaylistDetailHeaderRenderer: v.optional(
    v.object({
      header: v.optional(v.object({ musicResponsiveHeaderRenderer: v.optional(ResponsiveHeader) })),
    }),
  ),
});
const SectionList = v.object({
  sectionListRenderer: v.optional(v.object({ contents: v.optional(v.array(Section), []) })),
});
const Tabs = v.optional(
  v.array(v.object({ tabRenderer: v.optional(v.object({ content: v.optional(SectionList) })) })),
  [],
);
const BrowsePage = v.object({
  contents: v.optional(
    v.object({
      singleColumnBrowseResultsRenderer: v.optional(v.object({ tabs: Tabs })),
      twoColumnBrowseResultsRenderer: v.optional(
        v.object({ tabs: Tabs, secondaryContents: v.optional(SectionList) }),
      ),
    }),
  ),
  continuationContents: v.optional(
    v.object({
      gridContinuation: v.optional(RawList),
      musicPlaylistShelfContinuation: v.optional(RawList),
    }),
  ),
  onResponseReceivedActions: v.optional(
    v.array(
      v.object({
        appendContinuationItemsAction: v.optional(
          v.object({ continuationItems: v.optional(v.array(v.unknown()), []) }),
        ),
      }),
    ),
    [],
  ),
});
type BrowsePage = v.InferOutput<typeof BrowsePage>;

function parseBrowse(data: unknown, what: string): BrowsePage {
  const r = v.safeParse(BrowsePage, data);
  if (!r.success) throw new YtmShapeError(`${what}: unexpected browse shape`);
  return r.output;
}

function sections(page: BrowsePage): v.InferOutput<typeof Section>[] {
  const c = page.contents;
  const tabs = [
    ...(c?.singleColumnBrowseResultsRenderer?.tabs ?? []),
    ...(c?.twoColumnBrowseResultsRenderer?.tabs ?? []),
  ];
  return [
    ...tabs.flatMap((t) => t.tabRenderer?.content?.sectionListRenderer?.contents ?? []),
    ...(c?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents ?? []),
  ];
}

/** Rows of a list (first page or continuation) and the token of the next page. */
function listRows(
  page: BrowsePage,
  kind: "grid" | "playlist",
): { rows: unknown[]; token: string | null } {
  const lists = [
    ...sections(page).map((s) => (kind === "grid" ? s.gridRenderer : s.musicPlaylistShelfRenderer)),
    kind === "grid"
      ? page.continuationContents?.gridContinuation
      : page.continuationContents?.musicPlaylistShelfContinuation,
  ];
  const rows: unknown[] = [];
  let token: string | null = null;
  const take = (items: unknown[]) => {
    for (const item of items) {
      const c = v.safeParse(ContinuationItem, item);
      if (c.success)
        token = c.output.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
      else rows.push(item);
    }
  };
  for (const list of lists) {
    if (!list) continue;
    take(list.items ?? list.contents ?? []);
    token ??= list.continuations?.[0]?.nextContinuationData?.continuation ?? null;
  }
  for (const a of page.onResponseReceivedActions)
    take(a.appendContinuationItemsAction?.continuationItems ?? []);
  return { rows, token };
}

const LibraryItem = v.object({
  musicTwoRowItemRenderer: v.object({
    title: RawText,
    subtitle: v.optional(RawText),
    navigationEndpoint: v.optional(BrowseEndpoint),
    thumbnailRenderer: v.optional(RawThumbnail),
    menu: v.optional(
      v.object({
        menuRenderer: v.optional(v.object({ items: v.optional(v.array(v.unknown()), []) })),
      }),
    ),
  }),
});
/** A menu entry only the playlist's owner (or a collaborator) gets. */
const EditMenuItem = v.object({
  menuNavigationItemRenderer: v.object({
    navigationEndpoint: v.object({ playlistEditorEndpoint: v.looseObject({}) }),
  }),
});

function ownerFrom(runs: readonly RawRun[]): ProviderPlaylist["owner"] {
  for (const r of runs) {
    const id = runBrowseId(r);
    if (id?.startsWith("UC")) return { id, name: r.text };
  }
  return undefined;
}

/** A library page (`FEmusic_liked_playlists` or its continuation): the playlists and the next page's token. */
export function mapLibraryPage(
  data: unknown,
  skip?: SkipFn,
): { playlists: ProviderPlaylist[]; token: string | null } {
  const { rows, token } = listRows(parseBrowse(data, "library"), "grid");
  const playlists: ProviderPlaylist[] = [];
  for (const row of rows) {
    const r = v.safeParse(LibraryItem, row);
    if (!r.success) {
      skip?.("not a library item", {});
      continue;
    }
    const item = r.output.musicTwoRowItemRenderer;
    const browse = item.navigationEndpoint?.browseEndpoint;
    const name = runsText(item.title);
    const pageType =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    // The "New playlist" tile has no browse endpoint; albums/artists can't appear on this page.
    if (!browse?.browseId.startsWith("VL") || pageType !== "MUSIC_PAGE_TYPE_PLAYLIST") {
      if (browse) skip?.("not a playlist", { id: browse.browseId, title: name });
      continue;
    }
    const id = browse.browseId.slice(2);
    if (id === LIKED_PLAYLIST_ID) continue;
    const subtitle = item.subtitle?.runs ?? [];
    const playlist: ProviderPlaylist = {
      provider: "ytmusic",
      id,
      name,
      writable: (item.menu?.menuRenderer?.items ?? []).some((m) => v.is(EditMenuItem, m)),
    };
    const owner = ownerFrom(subtitle);
    if (owner) playlist.owner = owner;
    const count = countFrom(subtitle);
    if (count !== undefined) playlist.trackCount = count;
    const artUrl = largestRaw(item.thumbnailRenderer);
    if (artUrl) playlist.artUrl = artUrl;
    playlists.push(playlist);
  }
  return { playlists, token };
}

/** Playlist metadata from the first page of `browse VL<id>`; null when the page has no playlist header. */
export function mapPlaylistHeader(id: string, data: unknown): ProviderPlaylist | null {
  let header: ResponsiveHeader | undefined;
  let editable = false;
  for (const s of sections(parseBrowse(data, `playlist ${id}`))) {
    const editableHeader =
      s.musicEditablePlaylistDetailHeaderRenderer?.header?.musicResponsiveHeaderRenderer;
    if (editableHeader) {
      header = editableHeader;
      editable = true;
      break;
    }
    if (s.musicResponsiveHeaderRenderer) {
      header = s.musicResponsiveHeaderRenderer;
      break;
    }
  }
  const name = runsText(header?.title).trim();
  if (!header || !name) return null;
  const playlist: ProviderPlaylist = { provider: "ytmusic", id, name, writable: editable };
  const description = runsText(
    header.description?.musicDescriptionShelfRenderer?.description,
  ).trim();
  if (description) playlist.description = description;
  const face = header.facepile?.avatarStackViewModel;
  const ownerId =
    face?.rendererContext?.commandContext?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
  const owner = face?.text?.content
    ? { ...(ownerId?.startsWith("UC") ? { id: ownerId } : {}), name: face.text.content }
    : ownerFrom(header.straplineTextOne?.runs ?? []);
  if (owner) playlist.owner = owner;
  const count = countFrom(header.secondSubtitle?.runs ?? []);
  if (count !== undefined) playlist.trackCount = count;
  const artUrl = largestRaw(header.thumbnail);
  if (artUrl) playlist.artUrl = artUrl;
  return playlist;
}

const PlaylistRow = v.object({
  musicResponsiveListItemRenderer: v.looseObject({
    musicItemRendererDisplayPolicy: v.optional(v.string()),
    playlistItemData: v.optional(
      v.object({ videoId: v.optional(v.string()), playlistSetVideoId: v.optional(v.string()) }),
    ),
  }),
});

/** Builds a youtubei.js list item node from a raw `musicResponsiveListItemRenderer`. */
export type ListItemFactory = (raw: Record<string, unknown>) => ListItem;

/**
 * Rows of a playlist page (first page or continuation) and the next page's token. Greyed-out rows (deleted/blocked
 * videos), podcast episodes and rows without an artist or duration are skipped.
 */
export function mapPlaylistRows(
  data: unknown,
  toItem: ListItemFactory,
  skip?: SkipFn,
): { entries: PlaylistEntry[]; token: string | null } {
  const { rows, token } = listRows(parseBrowse(data, "playlist"), "playlist");
  const entries: PlaylistEntry[] = [];
  for (const row of rows) {
    const r = v.safeParse(PlaylistRow, row);
    if (!r.success) {
      skip?.("not a playlist row", {});
      continue;
    }
    const raw = r.output.musicResponsiveListItemRenderer;
    const item = toItem(raw);
    const ref = {
      id: raw.playlistItemData?.videoId,
      title: item.title ?? item.flex_columns[0]?.title.toString(),
    };
    if (raw.musicItemRendererDisplayPolicy === "MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT") {
      skip?.("unavailable", ref);
      continue;
    }
    if (musicVideoType(item) === "MUSIC_VIDEO_TYPE_PODCAST_EPISODE") {
      skip?.("podcast episode", ref);
      continue;
    }
    const track = mapListTrack(item, {}, skip);
    if (!track) continue;
    const setVideoId = raw.playlistItemData?.playlistSetVideoId;
    entries.push(setVideoId ? { track, itemId: setVideoId } : { track });
  }
  return { entries, token };
}
