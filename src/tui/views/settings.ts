import type { Store } from "../store/index.ts";
import { pad } from "../text.ts";
import { BUILTIN_THEMES } from "../theme/themes.ts";
import type { Row, Seg, SelectableRow, ViewDef } from "./types.ts";

/**
 * Settings (DemoSpec §3.9, owner decision): rows for real config keys. Enter and → pick the next value, ← the previous;
 * each change goes to the daemon's `config.set`, which edits config.toml in place. The row shows the new value at once
 * and goes back to the old one if the daemon refuses it. Discord rows are laid out but arrive in M8.
 */

interface Setting {
  key: string;
  label: string;
  desc(s: Store): string;
  /** The values Enter/←/→ cycle through, in order; empty for rows that can't be changed yet. */
  options(s: Store): readonly unknown[];
}

const M8 = "available in M8";

const fixed = (text: string) => () => text;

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
    key: "ui.reduce_motion",
    label: "Reduce motion",
    desc: fixed("No marquee, no spinners, 1 Hz progress"),
    options: () => [false, true],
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
    options: () => [],
  },
  {
    key: "discord.private",
    label: "Discord private mode",
    desc: fixed("Hide presence until turned off"),
    options: () => [],
  },
  {
    key: "discord.show_when_paused",
    label: "Presence when paused",
    desc: fixed("Show “Paused” instead of clearing"),
    options: () => [],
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
    options: () => [false, true],
  },
  {
    key: "sources.order",
    label: "Audio sources",
    desc: fixed("Spotify source needs Premium (Connect)"),
    options: () => [
      ["local", "ytmusic"],
      ["local", "spotify", "ytmusic"],
      ["local", "ytmusic", "spotify"],
    ],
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
    options: () => [true, false],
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
  const p = pending(s);
  return p.has(st.key) ? p.get(st.key) : getPath(s.config, st.key);
}

function row(s: Store, st: Setting, w: number): Row {
  const lw = Math.min(24, Math.floor(w * 0.42));
  const vw = Math.max(6, w - lw - 4);
  const editable = st.options(s).length > 0;
  const segs: Seg[] = [{ text: st.label, w: lw, bold: true }];
  if (editable)
    segs.push({
      text: `${s.glyphs.lt} ${pad(showValue(settingValue(s, st)), vw)}${s.glyphs.gt}`,
      fg: "accent",
      bold: true,
    });
  else segs.push({ text: M8, fg: "text_dim" });
  return { type: "item", id: st.key, segs, match: st.label };
}

const settingOf = (r: SelectableRow | undefined) =>
  r?.type === "item" ? SETTINGS.find((x) => x.key === r.id) : undefined;

/** Pick the next (`dir` 1) or previous value of `st` and save it. */
export function cycle(s: Store, st: Setting, dir: 1 | -1): void {
  const opts = st.options(s);
  if (!opts.length) {
    s.toast("Discord presence arrives in M8");
    return;
  }
  const at = opts.findIndex((o) => same(o, settingValue(s, st)));
  const next = at < 0 ? (dir > 0 ? 0 : opts.length - 1) : (at + dir + opts.length) % opts.length;
  const value = opts[next];
  const p = pending(s);
  p.set(st.key, value);
  s.invalidate();
  void s.call("config.set", { key: st.key, value }).then((r) => {
    // A later change of the same key owns the row now.
    if (p.get(st.key) === value) p.delete(st.key);
    s.invalidate();
    if (r)
      s.toast(
        `${st.label}: ${showValue(value)}${r.restart ? " · restart the daemon to apply" : ""}`,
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
    const opts = st.options(store);
    return [
      [{ text: st.label, bold: true }],
      [{ text: st.desc(store), fg: "text_dim" }],
      [{ text: opts.length ? `Options: ${opts.map(showValue).join(" · ")}` : M8, fg: "text_dim" }],
    ];
  },
  enter({ store }) {
    customThemes(store);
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
