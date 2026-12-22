/**
 * A numbered list shown a page at a time (`more` for the next page). Numbers run on across pages, so "14" picks the
 * fourth item of page two. Items load on demand: liked songs or a long playlist are never fetched whole.
 */

export const PAGE_SIZE = 10;

export interface ListSpec<T> {
  /** First line of the first page, e.g. "Queue, 12 tracks:". */
  title: string;
  /** Said instead of the items when there are none. */
  empty: string;
  /** How picking works, said after each page ("Type a number to play it."). */
  hint?: string;
  /** Menus show whole; other lists come in pages. */
  pageSize?: number;
  load(offset: number, limit: number): Promise<{ items: T[]; total: number }>;
  text(item: T, index: number): string;
  pick?(item: T, index: number): Promise<void>;
}

/** A list as the prompt sees it, whatever its items are. */
export interface NumberedList {
  show(): Promise<string[]>;
  again(): Promise<string[]>;
  more(): Promise<string[]>;
  previous(): Promise<string[]>;
  choose(n: number): Promise<string | undefined>;
}

export class PagedList<T> implements NumberedList {
  readonly spec: ListSpec<T>;
  readonly #items = new Map<number, T>();
  #total: number | null = null;
  /** Index of the first item of the page shown last. */
  #start = 0;

  constructor(spec: ListSpec<T>) {
    this.spec = spec;
  }

  static of<T>(spec: Omit<ListSpec<T>, "load">, items: readonly T[]): PagedList<T> {
    return new PagedList({
      ...spec,
      load: async (offset, limit) => ({
        items: items.slice(offset, offset + limit),
        total: items.length,
      }),
    });
  }

  get #size(): number {
    return this.spec.pageSize ?? PAGE_SIZE;
  }

  async #page(start: number): Promise<string[]> {
    const end = Math.min(start + this.#size, this.#total ?? Number.POSITIVE_INFINITY);
    let missing = start;
    while (missing < end && this.#items.has(missing)) missing++;
    if (missing < end || this.#total === null) {
      const r = await this.spec.load(missing, end - missing || this.#size);
      this.#total = r.total;
      r.items.forEach((it, i) => this.#items.set(missing + i, it));
    }
    const total = this.#total ?? 0;
    this.#start = start;
    if (total === 0) return [this.spec.empty];
    const out = start === 0 ? [this.spec.title] : [];
    const last = Math.min(start + this.#size, total);
    for (let i = start; i < last; i++) {
      const it = this.#items.get(i);
      if (it !== undefined) out.push(`${i + 1}. ${this.spec.text(it, i)}`);
    }
    const pages = Math.ceil(total / this.#size);
    const page = Math.floor(start / this.#size) + 1;
    if (pages > 1)
      out.push(`Page ${page} of ${pages}.${page < pages ? " Type more for the next page." : ""}`);
    if (this.spec.hint) out.push(this.spec.hint);
    return out;
  }

  /** The first page. */
  show(): Promise<string[]> {
    return this.#page(0);
  }

  /** The page shown last, again (after `back`). */
  again(): Promise<string[]> {
    return this.#page(this.#start);
  }

  async more(): Promise<string[]> {
    const next = this.#start + this.#size;
    if (this.#total !== null && next >= this.#total) return ["That was the last page."];
    return this.#page(next);
  }

  async previous(): Promise<string[]> {
    if (this.#start === 0) return ["This is the first page."];
    return this.#page(Math.max(0, this.#start - this.#size));
  }

  /** Run the pick action on item `n` (1-based), loading it when its page wasn't shown; a message when there is none. */
  async choose(n: number): Promise<string | undefined> {
    const total = this.#total ?? 0;
    const pick = this.spec.pick;
    if (!pick) return "Nothing to pick in this list.";
    if (!Number.isInteger(n) || n < 1 || n > total)
      return total === 0 ? "The list is empty." : `Pick a number from 1 to ${total}.`;
    let item = this.#items.get(n - 1);
    if (item === undefined) {
      const r = await this.spec.load(n - 1, 1);
      item = r.items[0];
      if (item === undefined) return `Item ${n} is gone; the list changed.`;
      this.#items.set(n - 1, item);
    }
    await pick(item, n - 1);
    return undefined;
  }
}
