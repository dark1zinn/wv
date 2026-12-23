/**
 * Zen's animations: named numbers that move to a target over time. Painting reads `value(key)` and never changes them;
 * while `busy()`, the app repaints at the animation frame rate.
 */

export type Ease = "linear" | "out" | "inOut";

const EASE: Record<Ease, (t: number) => number> = {
  linear: (t) => t,
  out: (t) => 1 - (1 - t) ** 3,
  inOut: (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
};

interface Tween {
  from: number;
  to: number;
  start: number;
  /** 0: arrived. */
  duration: number;
  ease: Ease;
}

export class Tweens<Key extends string> {
  readonly #now: () => number;
  /** `ui.reduce_motion`: every move arrives at once. */
  readonly #still: () => boolean;
  readonly #tweens = new Map<Key, Tween>();

  constructor(now: () => number, still: () => boolean) {
    this.#now = now;
    this.#still = still;
  }

  /** Where `key` is now (0 before its first use). `step` holds the value for that many ms at a time. */
  value(key: Key, step = 0): number {
    const t = this.#tweens.get(key);
    if (!t) return 0;
    let elapsed = this.#now() - t.start;
    if (elapsed >= t.duration || this.#still()) return t.to;
    if (step) elapsed = Math.floor(elapsed / step) * step;
    return t.from + (t.to - t.from) * EASE[t.ease](Math.max(0, elapsed) / t.duration);
  }

  /** Where `key` is going. */
  target(key: Key): number {
    return this.#tweens.get(key)?.to ?? 0;
  }

  set(key: Key, to: number): void {
    this.#tweens.set(key, { from: to, to, start: 0, duration: 0, ease: "linear" });
  }

  move(key: Key, to: number, duration: number, ease: Ease): void {
    if (this.#still()) return this.set(key, to);
    this.#tweens.set(key, { from: this.value(key), to, start: this.#now(), duration, ease });
  }

  moving(key: Key): boolean {
    const t = this.#tweens.get(key);
    return t !== undefined && !this.#still() && this.#now() - t.start < t.duration;
  }

  busy(): boolean {
    for (const key of this.#tweens.keys()) if (this.moving(key)) return true;
    return false;
  }
}
