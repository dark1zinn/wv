import { afterAll, beforeAll, expect, test } from "bun:test";
import { openFixMatch } from "../../../src/tui/components/fixmatch.ts";
import { messagesDialog } from "../../../src/tui/store/palette.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import { GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import {
  BUILTIN_THEMES,
  type BuiltinThemeName,
  builtinTheme,
  contrastRatio,
  THEME_TOKENS,
  type Theme,
} from "../../../src/tui/theme/themes.ts";
import type { ViewId } from "../../../src/tui/views/types.ts";
import { type Harness, storeWithFake } from "./helpers.tsx";
import { type Pair, Recorder, record } from "./paint.ts";

/**
 * PLAN §17.5 contrast, measured on what is drawn: every screen state below is painted per theme, and each foreground
 * and background pair that text or a mark is drawn with must reach WCAG's ratio. Text: 7:1 in `high-contrast`,
 * 4.5:1 elsewhere. Marks (borders, bars, icons): 3:1.
 */

let h: Harness;
beforeAll(async () => {
  // Playing: the now-playing bar, lyrics and playing marks draw their active colours.
  h = await storeWithFake({ seed: (st) => void (st.status = "playing") });
});
afterAll(() => h.close());

const VIEWS: ViewId[] = [
  "liked",
  "search",
  "albums",
  "artists",
  "local",
  "playlists",
  "queue",
  "downloads",
  "sync",
  "accounts",
  "settings",
  "lyrics",
];

/** Paint `s` with the cursor on each row in turn (highlighted rows draw every mark on the selection colour). */
function eachRow(s: Store, rec: Recorder): void {
  const n = s.rows().length;
  for (let i = 0; i < Math.min(n, 40); i++) {
    s.cursor().cur = i;
    record(s, rec);
  }
}

/** Every state the contrast check paints, for the current theme. */
async function paintAll(s: Store, rec: Recorder): Promise<void> {
  s.ui.showInfo = true;
  for (const id of VIEWS) {
    s.goView({ id, arg: "" });
    await s.idle();
    s.ui.focus = "main";
    eachRow(s, rec);
    s.ui.focus = "side";
    record(s, rec);
    s.ui.focus = "right";
    record(s, rec);
  }
  s.goView({ id: "playlist", arg: "g1" });
  await s.idle();
  eachRow(s, rec);

  // Selection range, modes, filter.
  s.goView({ id: "liked", arg: "" });
  await s.idle();
  s.cursor().cur = 2;
  s.run("selectAll");
  record(s, rec);
  s.run("cancel");
  s.run("visual");
  record(s, rec);
  s.normal();
  s.key("/");
  s.key("a");
  record(s, rec);
  s.key("Esc");

  // Overlays.
  s.toast("info toast");
  s.toast("warning toast", "warn");
  s.toast("error toast", "error");
  s.toast("action toast", "warn", { action: () => {} });
  record(s, rec);
  s.dismissErrors();
  s.run("palette");
  record(s, rec);
  s.key("Down");
  record(s, rec);
  s.closeOverlay();
  s.run("help");
  record(s, rec);
  s.closeOverlay();
  s.openDialog(messagesDialog());
  record(s, rec);
  s.closeOverlay();
  const low = s.rows().find((r) => r.type === "track" && r.track.flagged);
  if (low?.type === "track") {
    openFixMatch(s, low.track);
    await s.idle();
    record(s, rec);
    s.key("Down");
    record(s, rec);
    s.closeOverlay();
  }
  s.d.network = { online: false };
  record(s, rec);
  s.d.network = { online: true };
}

/** `#rrggbb` → the token names it stands for in `theme` (for messages). */
function names(theme: Theme, c: string): string {
  const ts = THEME_TOKENS.filter((t) => theme[t] === c);
  return ts.length ? ts.join("|") : c;
}

function failures(theme: Theme, pairs: Iterable<Pair>): string[] {
  const textMin = theme.name === "high-contrast" ? 7 : 4.5;
  const out: string[] = [];
  for (const p of pairs) {
    const min = p.kind === "text" ? textMin : 3;
    const r = contrastRatio(p.fg, p.bg);
    if (r < min)
      out.push(
        `${p.kind} ${names(theme, p.fg)} on ${names(theme, p.bg)}: ${r.toFixed(2)} < ${min} (“${p.sample}”)`,
      );
  }
  return [...new Set(out)].sort();
}

for (const name of BUILTIN_THEMES as readonly BuiltinThemeName[])
  test(`${name}: every drawn pair reaches its contrast ratio`, async () => {
    const s = h.store;
    s.theme = builtinTheme(name);
    for (const icons of ["unicode", "ascii"] as const) {
      s.glyphs = GLYPHS[icons];
      const rec = new Recorder(s.W, s.H);
      await paintAll(s, rec);
      // Guards against a check that passes because nothing was painted: text landed on every background.
      const bgs = new Set([...rec.pairs.values()].map((p) => p.bg));
      for (const t of ["bg", "surface", "sel_bg", "accent", "warn"] as const)
        expect(bgs).toContain(s.theme[t]);
      expect(failures(s.theme, rec.pairs.values())).toEqual([]);
    }
  });
