import type { RpcClient } from "../ipc/client.ts";
import type {
  AlbumView,
  ArtistView,
  PlayerSnapshot,
  QueueView,
  TrackInfo,
  TrackItemView,
} from "../ipc/protocol.ts";
import type { Method, Params } from "../ipc/schema.ts";
import { isCompiled } from "../core/self.ts";

/**
 * `wv --bench` for the TUI (PLAN §24): the real App on OpenTUI's test renderer (no terminal, no daemon) against an
 * in-memory library of `rows` liked tracks. It times the first frame and each frame while scrolling, opening views,
 * typing in the `/` filter and while the Zen layout moves. Modules load on demand so importing this file costs the CLI nothing.
 */

export interface TuiBenchOptions {
  /** Liked tracks in the synthetic library; default 100 000. */
  rows?: number;
  /** Print the table to stdout; default true. */
  print?: boolean;
  signal?: AbortSignal;
}

export interface TuiBenchResult {
  /** Store start (every state fetch answered at once) to the first frame on screen. Budget 150 ms. */
  firstFrameMs: number;
  /** Each frame while scrolling the liked list (line, page, end, top). Budget 8 ms typical, 16 ms worst. */
  scrollFramesMs: number[];
  /** Each frame while opening views (and the frame their data arrives in). */
  viewFramesMs: number[];
  /** Each frame while typing into and clearing the `/` filter of the liked list. */
  typingFramesMs: number[];
  /** Each frame while Zen moves: its panels, and the way between stage and list. Budget 4 ms typical. */
  zenFramesMs: number[];
}

const W = 120;
const H = 36;
const ALBUM_SIZE = 10;
const ARTISTS = 5000;
const SCROLL_FRAMES = 200;
const TYPE_ROUNDS = 5;
const QUERY = "lumen";

/** p-th percentile (0–100) of `xs` by nearest rank. */
export function percentile(xs: readonly number[], p: number): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}

/** The synthetic library: deterministic titles, artists and albums, every flag mix the rows draw. */
function library(n: number): TrackItemView[] {
  const words = [
    "Harbor",
    "Lights",
    "Static",
    "Orchard",
    "Neon",
    "Tidal",
    "Ember",
    "Signal",
    "Paper",
    "Glow",
  ];
  const items: TrackItemView[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const album = Math.floor(i / ALBUM_SIZE);
    const track: TrackInfo = {
      id: i + 1,
      title: `${words[i % 10]} ${words[(i * 7) % 10]} ${i}`,
      artists: [`Artist ${album % ARTISTS}`],
      album: `Album ${album}`,
      year: 1970 + (album % 55),
      durationMs: 120_000 + ((i * 7919) % 240_000),
      source: i % 3 === 0 ? "local" : "ytmusic",
      path: null,
      services: i % 4 === 0 ? ["spotify"] : ["spotify", "ytmusic"],
      local: i % 3 === 0,
      liked: ["spotify"],
      confidence: i % 3 === 0 ? null : i % 11 === 0 ? 0.6 : 0.9,
    };
    items[i] = { index: i, track, likedAt: null };
  }
  return items;
}

/**
 * A daemon that answers from memory, one reply at a time when the bench sends it (`reply`): like replies read off a
 * socket, a frame can paint between two windows of a long list. Methods the views don't need fail (quietly, for the
 * store).
 */
function memoryClient(
  items: TrackItemView[],
  config: unknown,
): {
  client: Pick<RpcClient, "call" | "subscribe">;
  /** Send the oldest pending reply. */
  reply: () => void;
  pending: () => number;
} {
  const first = items[0]!.track;
  const player: PlayerSnapshot = {
    status: "paused",
    track: first,
    positionMs: 63_000,
    durationMs: first.durationMs,
    volume: 70,
    muted: false,
    shuffle: false,
    repeat: "all",
    index: 0,
    queueLength: 50,
    engine: "mpv",
    sampledAt: Date.now(),
    stream: { codec: "opus", bitrateKbps: 160 },
  };
  const queue: QueueView = {
    index: 0,
    items: items.slice(0, 50).map((it, index) => ({ index, track: it.track })),
    canUndo: false,
    canRedo: false,
    autoplay: { enabled: false, source: null, items: [] },
  };
  const albums: AlbumView[] = [];
  for (let a = 0; a * ALBUM_SIZE < items.length; a++)
    albums.push({
      id: a + 1,
      title: `Album ${a}`,
      artist: `Artist ${a % ARTISTS}`,
      year: 1970 + (a % 55),
      trackCount: ALBUM_SIZE,
      artUrl: null,
    });
  const artists: ArtistView[] = Array.from({ length: ARTISTS }, (_, i) => ({
    id: i + 1,
    name: `Artist ${i}`,
    trackCount: Math.ceil(items.length / ARTISTS),
  }));
  const page = <T>(xs: T[], p: { offset?: number; limit?: number }) => {
    const offset = p.offset ?? 0;
    return { items: xs.slice(offset, offset + (p.limit ?? 200)), total: xs.length };
  };
  const answers: Partial<Record<Method, (p: never) => unknown>> = {
    "ui.get": () => ({ values: {} }),
    "player.state": () => player,
    "queue.list": () => queue,
    "providers.list": () => ({ providers: [] }),
    "playlists.list": () => ({ playlists: [], groups: [] }),
    "downloads.list": () => ({
      jobs: [],
      counts: { queued: 0, running: 0, done: 0, failed: 0, canceled: 0 },
    }),
    "sync.issues": () => ({ issues: [] }),
    "config.get": () => ({ config, path: "" }),
    "network.status": () => ({ online: true }),
    "library.tracks": (p: Params<"library.tracks">) =>
      page(p.view === "local" ? items.filter((it) => it.track.local) : items, p),
    "library.albums": (p: Params<"library.albums">) => page(albums, p ?? {}),
    "library.artists": (p: Params<"library.artists">) => page(artists, p ?? {}),
  };
  const replies: (() => void)[] = [];
  const call = (method: Method, params: unknown) =>
    new Promise((resolve, reject) =>
      replies.push(() => {
        const answer = answers[method];
        if (answer) resolve(answer(params as never));
        else reject(new Error(`${method} isn't in the bench`));
      }),
    );
  return {
    client: { call: call as RpcClient["call"], subscribe: async () => {} },
    reply: () => {
      replies.shift()?.();
    },
    pending: () => replies.length,
  };
}

export async function runTuiBench(opts: TuiBenchOptions = {}): Promise<TuiBenchResult> {
  // Same as `runTui`: from source, Solid's JSX transform must be registered before app.tsx loads.
  if (!isCompiled()) (await import("@opentui/solid/bun-plugin")).ensureSolidTransformPlugin();
  const [
    { App },
    { testRender },
    { createComponent },
    { Store },
    { builtinTheme },
    { defaultConfig },
  ] = await Promise.all([
    import("./app.tsx"),
    import("@opentui/solid"),
    import("solid-js"),
    import("./store/index.ts"),
    import("./theme/themes.ts"),
    import("../core/config/load.ts"),
  ]);
  const signal = opts.signal;
  const items = library(opts.rows ?? 100_000);
  const config = structuredClone(defaultConfig);
  config.ui.icons = "unicode";
  const { client, reply, pending } = memoryClient(items, config);
  const tick = () => new Promise<void>((r) => setImmediate(r));

  const t0 = performance.now();
  const store = new Store({
    client,
    config: structuredClone(config),
    theme: builtinTheme("wave"),
    loadTheme: async () => builtinTheme("wave"),
    loadOverrides: async () => ({ problems: [] }),
    exit: () => {},
    width: W,
    height: H,
  });
  // Every reply as soon as it is asked for: the state a real start loads over the socket.
  let started = false;
  const start = store.start().then(() => void (started = true));
  while (!started) {
    while (pending()) reply();
    await tick();
  }
  await start;
  const t = await testRender(() => createComponent(App, { store }), { width: W, height: H });
  try {
    await t.renderOnce();
    const firstFrameMs = performance.now() - t0;

    const render = async (out: number[]) => {
      const a = performance.now();
      await t.renderOnce();
      out.push(performance.now() - a);
    };
    /** Time the frame after `step`, then each frame that shows data the step made the store fetch. */
    const frame = async (step: () => void, out: number[]) => {
      signal?.throwIfAborted();
      step();
      await render(out);
      for (let v = store.dataVersion; pending() > 0;) {
        reply();
        await tick();
        if (store.dataVersion === v) continue;
        v = store.dataVersion;
        await render(out);
      }
    };

    // Let the first page of Liked land before timing the scroll.
    await frame(() => {}, []);
    const scrollFramesMs: number[] = [];
    for (let i = 0; i < SCROLL_FRAMES; i++) {
      const key = i % 50 === 49 ? "End" : i % 50 === 0 && i > 0 ? "Home" : i % 2 ? "PgDn" : "Down";
      await frame(() => store.key(key), scrollFramesMs);
    }

    const viewFramesMs: number[] = [];
    for (const id of ["albums", "artists", "local", "queue", "settings", "liked"] as const)
      await frame(() => store.goView({ id, arg: "" }), viewFramesMs);

    const typingFramesMs: number[] = [];
    await frame(() => store.key("/"), typingFramesMs);
    for (let r = 0; r < TYPE_ROUNDS; r++) {
      for (const ch of QUERY) await frame(() => store.key(ch), typingFramesMs);
      for (const _ of QUERY) await frame(() => store.key("BS"), typingFramesMs);
    }
    await frame(() => store.key("Esc"), typingFramesMs);

    const zenFramesMs: number[] = [];
    store.key("Z");
    await frame(() => {}, []);
    for (const key of ["Left", "Right", "Right", "Left", "2", "Esc"]) {
      await frame(() => store.key(key), zenFramesMs);
      while (store.zen.busy()) {
        await Bun.sleep(5);
        await render(zenFramesMs);
      }
    }
    const result = { firstFrameMs, scrollFramesMs, viewFramesMs, typingFramesMs, zenFramesMs };
    if (opts.print ?? true) process.stdout.write(table(result, items.length));
    return result;
  } finally {
    t.renderer.destroy();
    store.dispose();
  }
}

/** The result as a plain table, with PLAN §24's budgets. */
function table(r: TuiBenchResult, rows: number): string {
  const ms = (n: number) => `${n.toFixed(1)} ms`;
  const lines: [string, string, string, string, string][] = [
    ["", "frames", "p50", "p95", "max"],
    ["first frame", "1", ms(r.firstFrameMs), "", ""],
  ];
  for (const [name, xs] of [
    ["scroll", r.scrollFramesMs],
    ["open views", r.viewFramesMs],
    ["filter typing", r.typingFramesMs],
    ["Zen moving", r.zenFramesMs],
  ] as const)
    lines.push([
      name,
      String(xs.length),
      ms(percentile(xs, 50)),
      ms(percentile(xs, 95)),
      ms(Math.max(...xs)),
    ]);
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...lines.map((l) => l[i]!.length)));
  const out = lines.map((l) =>
    l.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  "),
  );
  return `TUI frames, ${rows} liked tracks, ${W}×${H}\n${out.join("\n")}\nbudget: first frame ≤ 150 ms · frames ≤ 8 ms typical, ≤ 16 ms worst\n`;
}
