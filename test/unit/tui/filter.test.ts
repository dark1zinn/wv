import { afterEach, expect, test } from "bun:test";
import { runTuiBench } from "../../../src/tui/bench.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import type { Row } from "../../../src/tui/views/types.ts";
import { fuzzy } from "../../../src/tui/text.ts";
import { type Harness, storeWithFake } from "./helpers.tsx";
import { record } from "./paint.ts";

/** The `/` filter on a list longer than one window: it must agree with a plain scan while windows land. */

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const EXTRA = 450;

/** What the filter should show: every loaded row whose text fuzzy-matches, in order. */
const id = (r: Row) => (r.type === "header" ? r.text : r.id);
const expected = (s: Store, q: string) =>
  s
    .allRows()
    .filter((r) => r.type !== "header" && r.type !== "loading" && fuzzy(q, r.match) > 0)
    .map(id);
const shown = (s: Store) => s.rows().map(id);

test("typing, Backspace and windows landing keep the filter equal to a full scan", async () => {
  h = await storeWithFake({
    seed: (st) => {
      const base = st.lib.tracks[0]!;
      for (let i = 0; i < EXTRA; i++)
        st.lib.tracks.push({
          ...base,
          id: st.lib.tracks.length + 1,
          title: i === EXTRA - 1 ? "Quartz Needle" : `Filler ${i}`,
          liked: ["spotify"],
        });
    },
  });
  const s = h.store;
  s.goView({ id: "liked", arg: "" });
  await s.idle();
  expect(s.allRows().filter((r) => r.type === "loading").length).toBeGreaterThan(0);

  s.key("/");
  s.key("q");
  // The filter asks for every window; they land after this frame.
  record(s);
  await s.idle();
  expect(s.allRows().some((r) => r.type === "loading")).toBe(false);
  expect(shown(s)).toEqual(expected(s, "q"));
  for (const ch of "uartz") s.key(ch);
  expect(shown(s)).toEqual(expected(s, "quartz"));
  expect(s.rows()).toHaveLength(1);
  s.key("BS");
  s.key("BS");
  expect(shown(s)).toEqual(expected(s, "quar"));
  s.key("C-u");
  s.key("f");
  expect(shown(s)).toEqual(expected(s, "f"));
  expect(s.rows().length).toBeGreaterThan(EXTRA - 1);
});

test("the TUI bench runs on its synthetic library and times every phase", async () => {
  const r = await runTuiBench({ rows: 3000, print: false });
  expect(r.firstFrameMs).toBeGreaterThan(0);
  for (const xs of [r.scrollFramesMs, r.viewFramesMs, r.typingFramesMs]) {
    expect(xs.length).toBeGreaterThan(0);
    expect(xs.every((x) => Number.isFinite(x) && x >= 0)).toBe(true);
  }
});
