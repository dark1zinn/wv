import { expect, test } from "bun:test";
import { hslHex } from "../../../src/core/color.ts";
import type { RgbaImage } from "../../../src/core/png.ts";
import { coverPalette } from "../../../src/daemon/art.ts";
import { BUILTIN_THEMES, builtinTheme, contrastRatio } from "../../../src/tui/theme/themes.ts";
import {
  faint,
  mixPalette,
  type ZenPalette,
  zenPalette,
  zenTokens,
} from "../../../src/tui/theme/zen.ts";

/** Zen's colours come from any cover there is: what is written with them must stay readable on all of them. */

/** A cover of vertical stripes in these colours. */
function cover(...colors: string[]): RgbaImage {
  const side = 24;
  const data = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const n = Number.parseInt(colors[Math.floor((x * colors.length) / side)]!.slice(1), 16);
      data.set([(n >> 16) & 255, (n >> 8) & 255, n & 255, 255], (y * side + x) * 4);
    }
  return { width: side, height: side, data };
}

const COVERS: [string, RgbaImage][] = [
  ["white", cover("#ffffff")],
  ["black", cover("#000000")],
  ["near-grey", cover("#7f8180", "#828080")],
  ["black and white", cover("#000000", "#ffffff")],
  ["saturated red", cover("#ff0000")],
  ["red spot on black", cover(...Array.from({ length: 11 }, () => "#050505"), "#ff1020")],
  ["pastel", cover("#ffd1dc", "#c1e1c1", "#aec6cf")],
  ["mud", cover("#4b3621", "#3b3c36", "#483c32")],
  ...Array.from({ length: 12 }, (_, i): [string, RgbaImage] => [
    `hue ${i * 30}`,
    cover(hslHex(i * 30, 0.9, 0.5), hslHex(i * 30 + 40, 0.6, 0.25)),
  ]),
];

for (const name of BUILTIN_THEMES)
  test(`${name}: text and accent read on every cover, dim text at 3:1`, () => {
    const theme = builtinTheme(name);
    const min = name === "high-contrast" ? 7 : 4.5;
    const low: string[] = [];
    for (const [what, img] of COVERS)
      for (const background of ["cover", "theme"] as const) {
        const p = zenPalette(coverPalette(img), theme, background);
        const t = zenTokens(p, theme);
        const need = (label: string, fg: string, bg: string, ratio: number) => {
          const r = contrastRatio(fg, bg);
          if (r < ratio) low.push(`${what}, ${background}: ${label} ${r.toFixed(2)} < ${ratio}`);
        };
        for (const [end, bg] of [
          ["top", p.top],
          ["bottom", p.bottom],
        ] as const) {
          need(`accent at the ${end}`, p.accent, bg, min);
          need(`text at the ${end}`, p.text, bg, 4.5);
          need(`dim text at the ${end}`, t.text_dim, bg, 3);
          need(`the farthest lyrics line at the ${end}`, faint(t.text_dim, bg, 0.4), bg, 3);
        }
        need("text on a button", t.accent_text, p.accent, 4.5);
        need("selected text", t.sel_text, t.sel_bg, 4.5);
      }
    expect(low).toEqual([]);
  });

test("the background follows the cover's average, the accent its most vivid spot", () => {
  const p = coverPalette(cover(...Array.from({ length: 11 }, () => "#203050"), "#e08020"));
  expect(p.hue).toBeWithin(180, 260);
  expect(p.accentHue).toBeWithin(25, 40);
  const wave = zenPalette(p, builtinTheme("wave"), "cover");
  expect(wave.light).toBe(false);
  expect(zenPalette(p, builtinTheme("wave-light"), "cover").light).toBe(true);
  expect(zenPalette(p, builtinTheme("high-contrast"), "cover")).toMatchObject({
    top: "#000000",
    bottom: "#000000",
    text: "#ffffff",
  });
  // Without a cover, or with `ui.zen.background = "theme"`, the theme's own colours.
  const own = { top: "#161a23", bottom: "#0f1117", text: "#d8dee9" };
  expect(zenPalette(null, builtinTheme("wave"), "cover")).toMatchObject(own);
  expect(zenPalette(p, builtinTheme("wave"), "theme")).toMatchObject(own);
});

test("a crossfade starts at the old colours and ends at the new ones", () => {
  const theme = builtinTheme("wave");
  const [a, b] = [COVERS[4]!, COVERS[12]!].map(([, img]) =>
    zenPalette(coverPalette(img), theme, "cover"),
  ) as [ZenPalette, ZenPalette];
  expect(mixPalette(a, b, 0)).toEqual(a);
  expect(mixPalette(a, b, 1)).toEqual(b);
  const mid = mixPalette(a, b, 0.5);
  expect([a.accent, b.accent]).not.toContain(mid.accent);
});
