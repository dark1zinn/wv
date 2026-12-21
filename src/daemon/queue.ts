import type { RepeatMode } from "../ipc/protocol.ts";

/**
 * Play queue (PLAN §8.2, §11 `queue.*`). Pure state: the player controller decides when to move.
 *
 * Shuffle reorders the upcoming items physically (what you see is what plays) and remembers the original order,
 * so turning shuffle off restores it for every item still queued.
 */

export interface QueueItem {
  /** Stable identity within this queue; duplicates of a track get different uids. */
  uid: number;
  trackId: number;
}

interface Snapshot {
  items: QueueItem[];
  index: number;
  original: QueueItem[] | null;
}

const HISTORY = 50;

export type Rng = () => number;

export class Queue {
  #items: QueueItem[] = [];
  #index = -1;
  /** Pre-shuffle order; null while shuffle is off. */
  #original: QueueItem[] | null = null;
  #nextUid = 1;
  #undo: Snapshot[] = [];
  #redo: Snapshot[] = [];
  repeat: RepeatMode = "off";

  constructor(readonly rng: Rng = Math.random) {}

  get items(): readonly QueueItem[] {
    return this.#items;
  }
  get index(): number {
    return this.#index;
  }
  get current(): QueueItem | null {
    return this.#items[this.#index] ?? null;
  }
  get shuffle(): boolean {
    return this.#original !== null;
  }
  get canUndo(): boolean {
    return this.#undo.length > 0;
  }
  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /**
   * Point every item of track `from` at track `to` (the catalog merged them), history included. Items keep their
   * uids, so the playing item stays the playing item. Returns how many items changed.
   */
  retarget(from: number, to: number): number {
    const all = new Set<QueueItem>([...this.#items, ...(this.#original ?? [])]);
    for (const s of [...this.#undo, ...this.#redo])
      for (const it of [...s.items, ...(s.original ?? [])]) all.add(it);
    let n = 0;
    for (const it of all)
      if (it.trackId === from) {
        it.trackId = to;
        n++;
      }
    return n;
  }

  #make(trackIds: number[]): QueueItem[] {
    return trackIds.map((trackId) => ({ uid: this.#nextUid++, trackId }));
  }

  #snapshot(): Snapshot {
    return {
      items: [...this.#items],
      index: this.#index,
      original: this.#original && [...this.#original],
    };
  }

  #restore(s: Snapshot) {
    this.#items = s.items;
    this.#index = s.index;
    this.#original = s.original;
  }

  /** Record an undo step before a user edit. */
  #edit() {
    this.#undo.push(this.#snapshot());
    if (this.#undo.length > HISTORY) this.#undo.shift();
    this.#redo = [];
  }

  #shuffleFrom(start: number) {
    for (let i = this.#items.length - 1; i > start; i--) {
      const j = start + Math.floor(this.rng() * (i - start + 1));
      [this.#items[i], this.#items[j]] = [this.#items[j]!, this.#items[i]!];
    }
  }

  /** Replace the whole queue and point at `startIndex`. With shuffle on, the start item plays first. */
  replace(trackIds: number[], startIndex = 0) {
    this.#edit();
    this.#items = this.#make(trackIds);
    this.#index =
      trackIds.length === 0 ? -1 : Math.min(Math.max(startIndex, 0), trackIds.length - 1);
    if (this.#original !== null) {
      this.#original = [...this.#items];
      const [first] = this.#items.splice(this.#index, 1);
      this.#items.unshift(first!);
      this.#index = 0;
      this.#shuffleFrom(0);
    }
  }

  /** Insert after the current item ("next"), at the end, or before an absolute index. Returns the first new index. */
  insert(trackIds: number[], position: "next" | "end" | number): number {
    this.#edit();
    const items = this.#make(trackIds);
    const at =
      position === "next"
        ? this.#index + 1
        : position === "end"
          ? this.#items.length
          : Math.min(Math.max(position, 0), this.#items.length);
    this.#items.splice(at, 0, ...items);
    if (this.#index >= at && this.#index >= 0 && position !== "next") this.#index += items.length;
    if (this.#original !== null) {
      const cur = this.current;
      const origAt =
        position === "end" || !cur
          ? this.#original.length
          : this.#original.findIndex((x) => x.uid === cur.uid) + 1;
      this.#original.splice(origAt, 0, ...items);
    }
    if (this.#index < 0 && this.#items.length > 0) this.#index = 0;
    return at;
  }

  /** Remove items by index. Removing the current item leaves the index on the item that took its place. */
  remove(indices: number[]): { removedCurrent: boolean } {
    const valid = [...new Set(indices)]
      .filter((i) => i >= 0 && i < this.#items.length)
      .sort((a, b) => b - a);
    if (valid.length === 0) return { removedCurrent: false };
    this.#edit();
    let removedCurrent = false;
    const gone = new Set<number>();
    for (const i of valid) {
      gone.add(this.#items[i]!.uid);
      this.#items.splice(i, 1);
      if (i < this.#index) this.#index--;
      else if (i === this.#index) removedCurrent = true;
    }
    if (this.#original) this.#original = this.#original.filter((x) => !gone.has(x.uid));
    if (this.#items.length === 0) this.#index = -1;
    else if (this.#index >= this.#items.length) this.#index = this.#items.length - 1;
    return { removedCurrent };
  }

  move(from: number, to: number) {
    const n = this.#items.length;
    if (from < 0 || from >= n || to < 0 || to >= n || from === to) return;
    this.#edit();
    const cur = this.current;
    const [item] = this.#items.splice(from, 1);
    this.#items.splice(to, 0, item!);
    if (cur) this.#index = this.#items.indexOf(cur);
  }

  clear() {
    if (this.#items.length === 0) return;
    this.#edit();
    this.#items = [];
    this.#index = -1;
    if (this.#original) this.#original = [];
  }

  setShuffle(on: boolean) {
    if (on === this.shuffle) return;
    this.#edit();
    if (on) {
      this.#original = [...this.#items];
      this.#shuffleFrom(this.#index + 1);
      return;
    }
    const original = this.#original!;
    const present = new Set(this.#items.map((x) => x.uid));
    const known = new Set(original.map((x) => x.uid));
    const cur = this.current;
    this.#items = [
      ...original.filter((x) => present.has(x.uid)),
      ...this.#items.filter((x) => !known.has(x.uid)),
    ];
    this.#index = cur ? this.#items.indexOf(cur) : -1;
    this.#original = null;
  }

  /** Index of the item that follows the current one, honouring repeat. `auto` = the track ended by itself. */
  peekNext(auto: boolean): number | null {
    if (this.#items.length === 0) return null;
    if (auto && this.repeat === "one" && this.#index >= 0) return this.#index;
    if (this.#index + 1 < this.#items.length) return this.#index + 1;
    return this.repeat === "all" ? 0 : null;
  }

  peekPrev(): number | null {
    if (this.#items.length === 0) return null;
    if (this.#index > 0) return this.#index - 1;
    return this.repeat === "all" ? this.#items.length - 1 : null;
  }

  /** Move the cursor (playback navigation; not an undoable edit). */
  jump(index: number) {
    if (index >= 0 && index < this.#items.length) this.#index = index;
  }

  undo(): boolean {
    const s = this.#undo.pop();
    if (!s) return false;
    this.#redo.push(this.#snapshot());
    this.#restore(s);
    return true;
  }

  redo(): boolean {
    const s = this.#redo.pop();
    if (!s) return false;
    this.#undo.push(this.#snapshot());
    this.#restore(s);
    return true;
  }

  /** Persistable form: track ids in play order, cursor, and the pre-shuffle order as indices into `trackIds`. */
  serialize(): { trackIds: number[]; index: number; original: number[] | null } {
    const pos = new Map(this.#items.map((x, i) => [x.uid, i]));
    return {
      trackIds: this.#items.map((x) => x.trackId),
      index: this.#index,
      original: this.#original && this.#original.map((x) => pos.get(x.uid)!),
    };
  }

  static restore(
    s: { trackIds: number[]; index: number; original: number[] | null; repeat: RepeatMode },
    rng?: Rng,
  ): Queue {
    const q = new Queue(rng);
    q.#items = q.#make(s.trackIds);
    q.#index = s.trackIds.length === 0 ? -1 : Math.min(Math.max(s.index, 0), s.trackIds.length - 1);
    const items = q.#items;
    q.#original =
      s.original &&
      s.original.length === items.length &&
      s.original.every((i) => items[i] !== undefined)
        ? s.original.map((i) => items[i]!)
        : null;
    q.repeat = s.repeat;
    return q;
  }
}
