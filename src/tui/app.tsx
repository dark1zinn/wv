import { extend, useKeyboard, usePaste } from "@opentui/solid";
import { onCleanup } from "solid-js";
import { keysFromEvent } from "./keymap/index.ts";
import { ScreenRenderable } from "./components/screen.ts";
import type { Store } from "./store/index.ts";

extend({ wv_screen: ScreenRenderable });

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    wv_screen: typeof ScreenRenderable;
  }
}

/** Position updates while playing: 4 Hz, or 1 Hz with reduce_motion (PLAN §17.5). */
const TICK_MS = 250;
const REDUCED_TICK_MS = 1000;

/**
 * Root component: one full-screen painter fed by the store (components/screen.ts), the keyboard routed through the
 * store's keymap, and a clock that repaints only while something moves (position, marquee, a pending toast; faster
 * while Zen animates).
 */
export function App(props: { store: Store }) {
  const s = props.store;
  useKeyboard((e) => {
    for (const k of keysFromEvent(e)) s.key(k);
  });
  // Pasted text goes into whatever input has the keys (filter, search, palette), one character at a time.
  // Never in NORMAL: pasted letters would run as commands.
  usePaste((e) => {
    if (s.mode !== "INSERT" && s.mode !== "COMMAND") return;
    for (const ch of new TextDecoder().decode(e.bytes))
      if (ch >= " ") s.key(ch === " " ? "Space" : ch);
  });

  let timer: Timer | undefined;
  let animating = false;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(
      tick,
      animating ? s.zen.frameMs : s.config.ui.reduce_motion ? REDUCED_TICK_MS : TICK_MS,
    );
  };
  const tick = () => {
    // One more frame after an animation ends: it shows where things came to rest.
    const wasAnimating = animating;
    animating = s.zen.busy();
    if (animating || wasAnimating || s.d.player?.status === "playing") s.touch();
    schedule();
  };
  tick();
  // An animation that starts between two ticks speeds the clock up at once.
  const unsubscribe = s.subscribe(() => {
    if (animating || !s.zen.busy()) return;
    animating = true;
    schedule();
  });
  onCleanup(() => {
    clearTimeout(timer);
    unsubscribe();
  });

  return <wv_screen ref={(el: ScreenRenderable) => (el.store = s)} width="100%" height="100%" />;
}
