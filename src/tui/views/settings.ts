import { keyFor } from "../store/actions.ts";
import type { Store } from "../store/index.ts";
import { pad } from "../text.ts";
import { BUILTIN_THEMES } from "../theme/themes.ts";
import type { Row, Seg, SelectableRow, ViewDef } from "./types.ts";

/**
 * Settings (DemoSpec §3.9, owner decision): rows for real config keys. Enter and → pick the next value, ← the previous;
 * each change goes to the daemon's `config.set`, which edits config.toml in place. The row shows the new value at once
 * and goes back to the old one if the daemon refuses it. Discord private mode is daemon state, not a config key: its
 * row reads and writes the Discord mirror (`discord.set`).
 */

interface Setting {
  key: string;
  label: string;
  desc(s: Store): string;
  /** The values Enter/←/→ cycle through, in order. */
  options(s: Store): readonly unknown[];
  /** For rows that aren't config keys: the current value and how to change it (instead of `config.set`). */
  own?: { get(s: Store): unknown; set(s: Store, value: unknown): void };
  /** How a value reads (default `showValue`). */
  show?(s: Store, value: unknown): string;
}

const fixed = (text: string) => () => text;
const ON_OFF = () => [true, false];
const OFF_ON = () => [false, true];

/** Why Spotify can't play now, after a row's own description. */
function withProblem(s: Store, text: string): string {
  const problem = s.spotifySource().data?.problem;
  return problem ? `${text} · now: ${problem}` : text;
}

/**
 * `sources.spotify.device`: "" (automatic) and the devices Spotify knows now. A device configured this session that
 * is offline stays a choice after the end, so cycling past it doesn't lose it.
 */
function deviceOptions(s: Store): string[] {
  const names = (s.spotifySource().data?.devices ?? []).map((d) => d.name);
  const seen = s.viewState("settings:devices", () => new Set<string>());
  const set = s.config.sources.spotify.device;
  if (set) seen.add(set);
  return ["", ...names, ...[...seen].filter((n) => !names.includes(n))];
}

function showDevice(s: Store, v: unknown): string {
  if (v === "") return "automatic";
  const name = String(v);
  const devices = s.spotifySource().data?.devices;
  // Unknown until spotify.devices answers: no "offline" guess meanwhile.
  return devices && !devices.some((d) => d.name === name) ? `${name} (offline)` : name;
}

/** Custom theme names: `<themesDir>/*.toml` (loaded once per session). */
function customThemes(s: Store): string[] {
  const dir = s.deps.themesDir;
  if (!dir) return [];
  const r = s.resource<string[]>("settings:themes", async () => {
    const names: string[] = [];
    try {
      for await (const f of new Bun.Glob("*.toml").scan({ cwd: dir, onlyFiles: true }))
        names.push(f.slice(0, -".toml".length));
    } catch {
      // No themes directory: only the built-ins.
    }
    return names.filter((n) => !(BUILTIN_THEMES as readonly string[]).includes(n)).sort();
  });
  return r.data ?? [];
}

export const SETTINGS: readonly Setting[] = [
  {
    key: "ui.mode",
    label: "Interface",
    desc: (s) =>
      `Zen: only the playing song · ${keyFor(s, "ui.zen") ?? "the palette"} switches this session`,
    options: () => ["classic", "zen"],
  },
  {
    key: "ui.zen.background",
    label: "Zen background",
    desc: fixed("Tinted from the album cover, or the theme's colours"),
    options: () => ["cover", "theme"],
  },
  {
    key: "ui.zen.lyric_lines",
    label: "Zen lyric lines",
    desc: fixed("Lyrics lines on the player · 0 hides them"),
    options: () => [3, 5, 0, 1],
  },
  {
    key: "ui.zen.hints",
    label: "Zen hints",
    desc: fixed("auto hides them while no key or mouse is used"),
    options: () => ["auto", "always", "never"],
  },
  {
    key: "ui.keymap",
    label: "Keymap",
    desc: fixed("Opt-in vim or helix navigation"),
    options: () => ["default", "vim", "helix"],
  },
  {
    key: "ui.theme",
    label: "Theme",
    desc: fixed("auto follows the terminal background · mono is used automatically with NO_COLOR"),
    options: (s) => ["auto", ...BUILTIN_THEMES, ...customThemes(s)],
  },
  {
    key: "ui.icons",
    label: "Icons",
    desc: fixed("nerd needs a Nerd Font · ascii works in any terminal"),
    options: () => ["nerd", "unicode", "ascii"],
  },
  {
    key: "ui.layout",
    label: "Layout",
    desc: fixed(
      "auto follows the width · compact: icon sidebar, no info pane · wide: full sidebar and info pane whenever they fit",
    ),
    options: () => ["auto", "compact", "wide"],
  },
  {
    key: "ui.reduce_motion",
    label: "Reduce motion",
    desc: fixed("No marquee, no spinners, 1 Hz progress"),
    options: OFF_ON,
  },
  {
    key: "ui.images.protocol",
    label: "Album art",
    // Detection runs once, before OpenTUI takes the terminal: a new protocol takes effect when the TUI restarts.
    desc: (s) => `Detected: ${s.images.detail} · a change applies on the next start`,
    options: () => ["auto", "kitty", "sixel", "iterm", "halfblock", "none"],
  },
  {
    key: "ui.images.tmux_passthrough",
    label: "tmux passthrough",
    desc: fixed(
      "auto may run tmux set -p allow-passthrough on · force assumes it is on · off keeps graphics out of tmux",
    ),
    options: () => ["auto", "force", "off"],
  },
  {
    key: "discord.enabled",
    label: "Discord presence",
    desc: fixed("Listening to … with art and progress bar"),
    options: ON_OFF,
  },
  {
    key: "discord.private",
    label: "Discord private mode",
    desc: fixed("Hide presence until turned off · kept across restarts, not in config.toml"),
    options: OFF_ON,
    own: {
      get: (s) => s.d.discord?.private,
      set: (s, value) => s.setDiscord({ private: value === true }),
    },
  },
  {
    key: "discord.show_when_paused",
    label: "Presence when paused",
    desc: fixed("Show “Paused” instead of clearing"),
    options: OFF_ON,
  },
  {
    key: "integrations.notifications",
    label: "Notifications",
    desc: fixed("Desktop notification on each track change, only on errors, or never"),
    options: () => ["track-change", "errors", "off"],
  },
  {
    key: "integrations.mpris",
    label: "Media keys (MPRIS)",
    desc: fixed("Media keys, desktop widgets and status bars over D-Bus · applies at once"),
    options: ON_OFF,
  },
  {
    key: "likes.write_to",
    label: "Likes write to",
    desc: fixed("Where ♥ is saved"),
    options: () => ["all", "primary", ["spotify"], ["ytmusic"]],
  },
  {
    key: "likes.propagate",
    label: "Propagate likes",
    desc: fixed("Copy likes between Spotify and YT Music on sync"),
    options: OFF_ON,
  },
  {
    key: "sources.order",
    label: "Audio sources",
    desc: fixed(
      "Tried in this order · Spotify plays only with Play from Spotify on, before YT Music when not listed",
    ),
    options: () => [
      ["local", "ytmusic"],
      ["local", "spotify", "ytmusic"],
      ["local", "ytmusic", "spotify"],
    ],
  },
  {
    key: "sources.spotify.enabled",
    label: "Play from Spotify",
    desc: (s) =>
      withProblem(
        s,
        "Spotify plays the tracks it has (needs Premium) · YouTube Music fills in for the rest and when Spotify can’t play",
      ),
    options: OFF_ON,
  },
  {
    key: "sources.spotify.engine",
    label: "Spotify engine",
    desc: (s) =>
      withProblem(
        s,
        s.config.sources.spotify.engine === "librespot"
          ? "librespot: an unofficial private device named wv · install librespot ≥ 0.8, then wv login spotify --librespot"
          : "Spotify Connect: wv remote-controls your Spotify app or speaker · it must be running",
      ),
    options: () => ["spotify-connect", "librespot"],
  },
  {
    key: "sources.spotify.device",
    label: "Spotify device",
    desc: (s) =>
      withProblem(
        s,
        "Which Spotify Connect device plays · automatic: the active one, else the first that can · librespot always plays on wv",
      ),
    options: deviceOptions,
    show: showDevice,
  },
  {
    key: "playback.normalize",
    label: "Normalize",
    desc: fixed("mpv audio filter"),
    options: () => ["replaygain", "loudnorm", "off"],
  },
  {
    key: "playback.autoplay",
    label: "Autoplay radio",
    desc: fixed("Keep playing when the queue ends"),
    options: ON_OFF,
  },
];

/** `on`/`off` for booleans, lists joined with commas. */
export function showValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "on" : "off";
  if (Array.isArray(v)) return v.join(", ");
  return String(v ?? "");
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function getPath(obj: unknown, key: string): unknown {
  let node = obj;
  for (const k of key.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[k];
  }
  return node;
}

/** Values sent to the daemon and not answered yet, by key (what the row shows meanwhile). */
const pending = (s: Store) => s.viewState("settings:pending", () => new Map<string, unknown>());

export function settingValue(s: Store, st: Setting): unknown {
  if (st.own) return st.own.get(s);
  const p = pending(s);
  return p.has(st.key) ? p.get(st.key) : getPath(s.config, st.key);
}

const show = (s: Store, st: Setting, v: unknown) => (st.show ? st.show(s, v) : showValue(v));

function row(s: Store, st: Setting, w: number): Row {
  const lw = Math.min(24, Math.floor(w * 0.42));
  const vw = Math.max(6, w - lw - 4);
  const segs: Seg[] = [
    { text: st.label, w: lw, bold: true },
    { text: `${s.glyphs.lt} `, fg: "accent", bold: true, click: () => cycle(s, st, -1) },
    { text: pad(show(s, st, settingValue(s, st)), vw), fg: "accent", bold: true },
    { text: `${s.glyphs.gt} `, fg: "accent", bold: true, click: () => cycle(s, st, 1) },
  ];
  return { type: "item", id: st.key, segs, match: st.label };
}

const settingOf = (r: SelectableRow | undefined) =>
  r?.type === "item" ? SETTINGS.find((x) => x.key === r.id) : undefined;

/** Pick the next (`dir` 1) or previous value of `st` and save it. */
export function cycle(s: Store, st: Setting, dir: 1 | -1): void {
  const opts = st.options(s);
  const at = opts.findIndex((o) => same(o, settingValue(s, st)));
  const next = at < 0 ? (dir > 0 ? 0 : opts.length - 1) : (at + dir + opts.length) % opts.length;
  const value = opts[next];
  if (st.own) {
    st.own.set(s, value);
    return;
  }
  const p = pending(s);
  p.set(st.key, value);
  s.invalidate();
  void s.call("config.set", { key: st.key, value }).then((r) => {
    // A later change of the same key owns the row now.
    if (p.get(st.key) === value) p.delete(st.key);
    s.invalidate();
    if (r)
      s.toast(
        `${st.label}: ${show(s, st, value)}${r.restart ? " · restart the daemon to apply" : ""}`,
      );
  });
}

export const settingsView: ViewDef = {
  id: "settings",
  kind: "list",
  title: () => "Settings",
  crumb: () => ["Settings"],
  rows({ store }) {
    const w = store.geo().iw;
    return SETTINGS.map((st) => row(store, st, w));
  },
  foot: () => "Enter / ← → change the value · saved to config.toml",
  hint: () => "↵ / ← → change value · Tab panes · ? help",
  detail(r, { store }) {
    const st = settingOf(r);
    if (!st) return [];
    return [
      [{ text: st.label, bold: true }],
      [{ text: st.desc(store), fg: "text_dim" }],
      [
        {
          text: `Options: ${st
            .options(store)
            .map((v) => show(store, st, v))
            .join(" · ")}`,
          fg: "text_dim",
        },
      ],
    ];
  },
  enter({ store }) {
    customThemes(store);
    // Devices come and go: the device row cycles through the ones online now.
    store.spotifySource(true);
  },
  open(r, { store }) {
    const st = settingOf(r);
    if (!st) return false;
    cycle(store, st, 1);
    return true;
  },
  onAction(action, _n, { store }) {
    if (action !== "focusLeft" && action !== "focusRight") return false;
    const st = settingOf(store.currentRow());
    if (!st) return false;
    cycle(store, st, action === "focusRight" ? 1 : -1);
    return true;
  },
};
