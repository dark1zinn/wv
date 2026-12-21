import type {
  AlbumView,
  ArtistView,
  DownloadView,
  GroupView,
  IssueView,
  LyricsView,
  MatchCandidatesView,
  PlaylistView,
  ProviderView,
  TrackInfo,
} from "../../../src/ipc/protocol.ts";

/**
 * TUI fixture library modelled on the demo's (DemoSpec §3.3–§3.8): 8 albums, 42 tracks, playlists, downloads, sync
 * issues, accounts and lyrics. Every name is invented. Deterministic: the same flags as the demo's generator, so
 * snapshots stay stable. `createLibrary()` returns a fresh copy for each fake daemon.
 */

export interface FixtureAlbum {
  id: number;
  title: string;
  artist: string;
  year: number;
  /** Album colour hue (the art fallback), DemoSpec §9.1. */
  hue: number;
  tracks: [title: string, seconds: number][];
}

export const ALBUMS: readonly FixtureAlbum[] = [
  {
    id: 1,
    title: "Tidal Memory",
    artist: "Lumen Harbor",
    year: 2024,
    hue: 195,
    tracks: [
      ["Saltwater Lines", 214],
      ["Harbor Lights at 4AM", 251],
      ["Undertow", 198],
      ["Paper Boats", 233],
      ["Low Tide Choir", 276],
      ["Tidal Memory", 302],
    ],
  },
  {
    id: 2,
    title: "Paper Satellites",
    artist: "Static Orchard",
    year: 2022,
    hue: 28,
    tracks: [
      ["Paper Satellites", 225],
      ["Orbit of Small Things", 241],
      ["Radio Bloom", 189],
      ["Cathode Garden", 263],
      ["Static Orchard", 207],
    ],
  },
  {
    id: 3,
    title: "Low Light Rituals",
    artist: "Mara Quell",
    year: 2025,
    hue: 285,
    tracks: [
      ["Candle Math", 196],
      ["Velvet Hours", 228],
      ["Low Light Ritual", 245],
      ["Fold the Night", 211],
      ["Ember Index", 239],
      ["Quiet Engine", 254],
    ],
  },
  {
    id: 4,
    title: "Signal & Noise Club",
    artist: "The Velvet Index",
    year: 2023,
    hue: 330,
    tracks: [
      ["Signal & Noise", 218],
      ["Neon Receipt", 202],
      ["Club Static", 236],
      ["Dial Tone Heart", 247],
      ["After Hours Index", 279],
    ],
  },
  {
    id: 5,
    title: "Neon Monsoon",
    artist: "Kenji Arashi",
    year: 2021,
    hue: 170,
    tracks: [
      ["Neon Monsoon", 266],
      ["Shinjuku Rain Loop", 231],
      ["Platform 9 Drift", 244],
      ["Umbrella Market", 199],
      ["Last Train Glow", 288],
    ],
  },
  {
    id: 6,
    title: "Northern Static",
    artist: "Oslo Driftwood",
    year: 2020,
    hue: 215,
    tracks: [
      ["Fjord Signal", 258],
      ["Snowfield Radio", 223],
      ["Northern Static", 271],
      ["Pine & Copper", 205],
      ["Aurora Tape", 297],
    ],
  },
  {
    id: 7,
    title: "Glass Engines",
    artist: "Sabrina Coil",
    year: 2026,
    hue: 12,
    tracks: [
      ["Glass Engines", 219],
      ["Coil Spring", 186],
      ["Mirror Factory", 238],
      ["Pressure Waltz", 252],
      ["Glass Engines (Live at Hall 4)", 291],
    ],
  },
  {
    id: 8,
    title: "Field Recordings Vol. 2",
    artist: "Dust & Daylight",
    year: 2019,
    hue: 48,
    tracks: [
      ["Morning Static", 174],
      ["Gravel Hymn", 233],
      ["Porch Light Sessions", 246],
      ["Wheat Field Tape", 262],
      ["Dust & Daylight", 219],
    ],
  },
];

/** Library root the fake daemon reports (a neutral absolute path, not a home directory). */
export const MUSIC_ROOT = "/music";

/** A catalog track plus what the views need but TrackInfo doesn't carry. */
export interface FixtureTrack extends TrackInfo {
  albumId: number;
  /** Track number on the album. */
  no: number;
  /** Album 8 has no words (lyrics `♪ instrumental ♪`). */
  instrumental: boolean;
}

function buildTracks(): FixtureTrack[] {
  const out: FixtureTrack[] = [];
  ALBUMS.forEach((al, ai) => {
    al.tracks.forEach(([title, seconds], ti) => {
      // The demo's flag generator: a deterministic spread of availability, likes and match confidence.
      const h = (ai * 7 + ti * 13) % 10;
      const live = /Live/.test(title);
      const spotify = !(h === 3 || live);
      const ytmusic = h !== 7;
      const local = h % 3 === 0;
      const conf = h === 9 ? 0.63 : 0.88 + ((h * 3) % 10) / 100;
      const no = ti + 1;
      out.push({
        id: out.length + 1,
        title,
        artists: [al.artist],
        album: al.title,
        year: al.year,
        durationMs: seconds * 1000,
        source: local ? "local" : "ytmusic",
        path: local
          ? `${MUSIC_ROOT}/${al.artist}/${al.title} (${al.year})/${String(no).padStart(2, "0")} - ${title}.opus`
          : null,
        flagged: !local && conf < 0.72,
        services: [
          ...(spotify ? (["spotify"] as const) : []),
          ...(ytmusic ? (["ytmusic"] as const) : []),
        ],
        local,
        liked: [
          ...([0, 1, 2, 4, 6].includes(h) ? (["spotify"] as const) : []),
          ...([0, 2, 5, 6, 8].includes(h) ? (["ytmusic"] as const) : []),
        ],
        confidence: local || !ytmusic ? null : Math.round(conf * 100) / 100,
        albumId: al.id,
        no,
        instrumental: al.id === 8,
      });
    });
  });
  return out;
}

/** The demo's `pick(step, off, n)`: a spread of distinct track ids. */
function pick(tracks: FixtureTrack[], step: number, off: number, n: number): number[] {
  const out: number[] = [];
  const len = tracks.length;
  for (let i = 0; out.length < Math.min(n, len) && i < 2000; i++) {
    const t = tracks[(off + i * step + Math.floor((i * step) / len)) % len]!;
    if (!out.includes(t.id)) out.push(t.id);
  }
  return out;
}

/** Track id of the demo's `t<album><track>` (both 0-based). */
export function demoTrackId(album: number, track: number): number {
  let id = 0;
  for (let a = 0; a < album; a++) id += ALBUMS[a]!.tracks.length;
  return id + track + 1;
}

export interface FixturePlaylist {
  view: PlaylistView;
  trackIds: number[];
}

export interface FixtureLibrary {
  tracks: FixtureTrack[];
  albums: AlbumView[];
  artists: ArtistView[];
  playlists: FixturePlaylist[];
  groups: GroupView[];
  downloads: DownloadView[];
  issues: IssueView[];
  providers: ProviderView[];
}

/** Fixed clock for timestamps in the fixture (2026-12-01T12:00:00Z), so snapshots don't move. */
export const FIXTURE_NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 86_400_000;

export function createLibrary(): FixtureLibrary {
  const tracks = buildTracks();
  const albums: AlbumView[] = ALBUMS.map((a) => ({
    id: a.id,
    title: a.title,
    artist: a.artist,
    year: a.year,
    trackCount: a.tracks.length,
    artUrl: null,
  }));
  const artists: ArtistView[] = ALBUMS.map((a) => ({
    id: a.id,
    name: a.artist,
    trackCount: a.tracks.length,
  })).sort((a, b) => a.name.localeCompare(b.name));

  const playlist = (
    id: number,
    service: PlaylistView["service"],
    name: string,
    trackIds: number[],
    extra: Partial<PlaylistView> = {},
  ): FixturePlaylist => ({
    view: {
      id,
      service,
      externalId: `${service === "spotify" ? "sp" : "yt"}-fixture-${id}`,
      name,
      owner: "Demo Listener",
      writable: true,
      trackCount: trackIds.length,
      itemCount: trackIds.length,
      syncedAt: FIXTURE_NOW - 3 * 60_000,
      issues: 0,
      ...extra,
    },
    trackIds,
  });
  const nightDrive = pick(tracks, 5, 1, 14);
  const rainy = pick(tracks, 7, 4, 10);
  // Two YouTube-only tracks make the view group's "2 tracks only on YT Music" (DemoSpec §3.7 i3).
  const rainyYt = [
    ...rainy,
    ...tracks
      .filter((t) => !t.services.includes("spotify"))
      .slice(0, 2)
      .map((t) => t.id),
  ];
  const playlists: FixturePlaylist[] = [
    playlist(1, "spotify", "Night Drive", nightDrive),
    playlist(2, "ytmusic", "Night Drive", nightDrive),
    playlist(3, "spotify", "Focus Flow", pick(tracks, 3, 2, 12)),
    playlist(4, "spotify", "Rainy Sundays", rainy),
    playlist(5, "ytmusic", "Rainy Sundays", rainyYt),
    playlist(6, "ytmusic", "Gym Mix", pick(tracks, 11, 3, 16), { issues: 1 }),
    playlist(7, "spotify", "Road Trip 2026", pick(tracks, 9, 6, 18), { issues: 1 }),
    playlist(8, "ytmusic", "Discover Mix", pick(tracks, 13, 5, 20), {
      owner: "YouTube Music",
      writable: false,
    }),
  ];
  const views = (...ids: number[]) =>
    playlists.filter((p) => ids.includes(p.view.id)).map((p) => p.view);
  const groups: GroupView[] = [
    {
      id: 1,
      name: "Night Drive",
      mode: "mirror",
      primary: "spotify",
      members: views(1, 2),
      confirmed: true,
      baseAt: FIXTURE_NOW - 3 * 60_000,
      trackCount: nightDrive.length,
    },
    {
      id: 2,
      name: "Rainy Sundays",
      mode: "view",
      primary: null,
      members: views(4, 5),
      confirmed: true,
      baseAt: null,
      trackCount: rainyYt.length,
    },
  ];

  const track = (album: number, no: number) => tracks[demoTrackId(album, no) - 1]!;
  const download = (
    id: number,
    t: FixtureTrack,
    status: DownloadView["status"],
    progress: number,
    extra: Partial<DownloadView> = {},
  ): DownloadView => ({
    id,
    trackId: t.id,
    track: t,
    status,
    format: "opus",
    progress,
    speedBps: null,
    etaS: null,
    attempts: status === "queued" ? 0 : 1,
    error: null,
    path: null,
    nextAt: null,
    createdAt: FIXTURE_NOW - (10 - id) * 60_000,
    updatedAt: FIXTURE_NOW - (10 - id) * 30_000,
    ...extra,
  });
  const done = track(0, 0);
  const downloads: DownloadView[] = [
    download(1, track(2, 1), "running", 0.42, { speedBps: 2_100_000, etaS: 6 }),
    download(2, track(5, 3), "queued", 0),
    download(3, track(6, 2), "failed", 0.18, {
      error: "HTTP 403 — stream URL expired; will re-resolve on retry",
    }),
    download(4, done, "done", 1, {
      path: `${MUSIC_ROOT}/${done.artists[0]}/${done.album} (${done.year})/01 - ${done.title}.opus`,
    }),
  ];

  const live = tracks.find((t) => t.title === "Glass Engines (Live at Hall 4)")!;
  const velvet = tracks.find((t) => t.title === "Velvet Hours")!;
  const issues: IssueView[] = [
    {
      id: 1,
      kind: "unmatched",
      service: "spotify",
      track: live,
      playlist: { id: 7, name: "Road Trip 2026" },
      detail: null,
      createdAt: FIXTURE_NOW - DAY,
    },
    {
      id: 2,
      kind: "low_confidence",
      service: "ytmusic",
      track: velvet,
      playlist: null,
      detail: "matched a YT Music video at 0.63",
      createdAt: FIXTURE_NOW - 2 * DAY,
    },
    {
      id: 3,
      kind: "write_failed",
      service: "ytmusic",
      track: track(4, 2),
      playlist: { id: 6, name: "Gym Mix" },
      detail: "rate limited; retry scheduled",
      createdAt: FIXTURE_NOW - 3 * DAY,
    },
  ];

  const providers: ProviderView[] = [
    {
      id: "spotify-web",
      service: "spotify",
      enabled: true,
      state: "ok",
      account: { name: "Demo Listener" },
      roles: ["metadata", "library"],
      syncedAt: FIXTURE_NOW - 3 * 60_000,
    },
    {
      id: "spotify-api",
      service: "spotify",
      enabled: true,
      state: "expiring",
      account: { name: "Demo Listener", premium: true },
      roles: ["metadata", "library"],
      loginExpiresAt: FIXTURE_NOW + 12 * DAY,
      message: "refresh token expires in 12 days",
    },
    {
      id: "ytmusic",
      service: "ytmusic",
      enabled: true,
      state: "ok",
      account: { name: "Demo Listener" },
      roles: ["metadata", "library", "source"],
      syncedAt: FIXTURE_NOW - 10 * 60_000,
    },
  ];

  return { tracks, albums, artists, playlists, groups, downloads, issues, providers };
}

const LYRIC_POOL = [
  "Salt on the window, the radio low",
  "counting the boats as the harbor lights go",
  "you said the tide keeps a copy of us",
  "folded in paper and carried by dust",
  "stay till the morning, stay till it turns",
  "every small signal is something that burns",
  "I kept your number on the back of my hand",
  "drawn in a language the night understands",
  "lights on the overpass, slow and gold",
  "a song on repeat that is ten years old",
  "we were satellites made out of tape",
  "circling the city with nowhere to escape",
  "hold the line, hold the line",
  "static and silver, and almost on time",
  "the last train hums like it knows our names",
  "rain on the platform, it is never the same",
  "turn it up, turn it down, let the wave decide",
  "somewhere between the noise and the tide",
  "quiet engine, carry me home",
  "over the fjord where the signals roam",
  "every echo is a door left open",
  "every chorus is a promise unspoken",
  "and if the night forgets the words",
  "I will hum them back like migrating birds",
];

/** Synced lyrics as the demo generates them (DemoSpec §3.10): from 9 s, a blank line every 6 lines. */
export function lyricsFor(t: FixtureTrack, offsetMs = 0): LyricsView {
  if (t.instrumental)
    return {
      trackId: t.id,
      lines: null,
      plain: null,
      instrumental: true,
      source: "lrclib",
      offsetMs,
    };
  const lines: { atMs: number; text: string }[] = [];
  const end = t.durationMs / 1000 - 12;
  let at = 9;
  let i = (t.title.length * 7 + t.no) % LYRIC_POOL.length;
  while (at < end) {
    lines.push({ atMs: Math.round(at * 1000), text: LYRIC_POOL[i % LYRIC_POOL.length]! });
    at += 4.5 + ((i * 37) % 20) / 10;
    i++;
    if (i % 6 === 0) {
      lines.push({ atMs: Math.round(at * 1000), text: "" });
      at += 3;
    }
  }
  return { trackId: t.id, lines, plain: null, instrumental: false, source: "lrclib", offsetMs };
}

/** Fix-match candidates as in the demo's table (DemoSpec §4.6). */
export function matchCandidatesFor(t: FixtureTrack): MatchCandidatesView {
  const low = (t.confidence ?? 1) < 0.72;
  const artist = t.artists[0] ?? "";
  const cand = (
    n: number,
    title: string,
    channel: string,
    deltaS: number,
    kind: string,
    score: number,
    f: [number, number, number, number, number],
    current = false,
  ) => ({
    videoId: `vid${t.id}x${n}`,
    title,
    channel,
    durationMs: t.durationMs + deltaS * 1000,
    deltaMs: deltaS * 1000,
    kind,
    score,
    features: { title: f[0], artist: f[1], duration: f[2], type: f[3], penalty: f[4] },
    current,
  });
  const currentScore = Math.max(t.confidence ?? 0.88, 0.6);
  const candidates = [
    cand(
      1,
      t.title,
      `${artist} - Topic`,
      low ? 9 : 1,
      "song",
      currentScore,
      [0.97, 1, low ? 0.12 : 1, 0.08, low ? -0.25 : 0],
      true,
    ),
    cand(
      2,
      `${t.title} (Official Audio)`,
      artist,
      0,
      "video · official artist",
      0.91,
      [0.94, 1, 1, 0.04, 0],
    ),
    cand(3, `${t.title} (Live)`, `${artist} Live`, 34, "video", 0.41, [0.8, 0.9, 0, -0.02, -0.25]),
    cand(
      4,
      `${t.title} — sped up`,
      "nightcore uploads",
      -41,
      "video",
      0.22,
      [0.7, 0.3, 0, -0.02, -0.25],
    ),
  ].sort((a, b) => b.score - a.score);
  return {
    track: t,
    current: {
      videoId: `vid${t.id}x1`,
      method: "matcher",
      confidence: currentScore,
      pinned: false,
    },
    candidates,
  };
}
