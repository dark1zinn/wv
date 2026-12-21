/**
 * A long list fetched in windows (Liked songs can hold thousands of tracks): `ensure(from, to)` fetches the missing
 * windows that overlap the range; `get(i)` is the item or undefined while its window is loading. The total comes from
 * the first reply.
 */
export class PagedList<T> {
  static readonly PAGE = 200;
  total: number | null = null;
  readonly #pages = new Map<number, T[]>();
  readonly #loading = new Set<number>();
  #generation = 0;

  constructor(
    private readonly fetch: (
      offset: number,
      limit: number,
    ) => Promise<{ items: T[]; total: number }>,
    /** Called after a window arrives (the store's invalidate). */
    private readonly onLoad: () => void,
    /** Called when a window fails (the store's error toast). */
    private readonly onError: (e: unknown) => void,
  ) {}

  get(i: number): T | undefined {
    return this.#pages.get(Math.floor(i / PagedList.PAGE))?.[i % PagedList.PAGE];
  }

  /** Items loaded so far, in order with gaps skipped (filters, play contexts). */
  loaded(): T[] {
    return [...this.#pages.keys()].sort((a, b) => a - b).flatMap((p) => this.#pages.get(p)!);
  }

  /** Fetch the windows overlapping [from, to) that are neither loaded nor loading. */
  ensure(from: number, to: number): void {
    const last = this.total === null ? 0 : Math.max(0, Math.ceil(this.total / PagedList.PAGE) - 1);
    const p0 = Math.max(0, Math.floor(from / PagedList.PAGE));
    const p1 = Math.min(last, Math.floor(Math.max(from, to - 1) / PagedList.PAGE));
    for (let p = p0; p <= Math.max(p0, p1); p++) {
      if (this.#pages.has(p) || this.#loading.has(p)) continue;
      if (this.total !== null && p > last) break;
      this.#load(p);
    }
  }

  /** Drop everything and fetch the first window again (library changed). Keeps showing old data until it lands. */
  refresh(): void {
    this.#generation++;
    this.#loading.clear();
    const gen = this.#generation;
    this.#loading.add(0);
    this.fetch(0, PagedList.PAGE).then(
      (r) => {
        if (gen !== this.#generation) return;
        this.#loading.delete(0);
        this.#pages.clear();
        this.#pages.set(0, r.items);
        this.total = r.total;
        this.onLoad();
      },
      (e) => {
        if (gen === this.#generation) this.#loading.delete(0);
        this.onError(e);
      },
    );
  }

  #load(p: number): void {
    const gen = this.#generation;
    this.#loading.add(p);
    this.fetch(p * PagedList.PAGE, PagedList.PAGE).then(
      (r) => {
        if (gen !== this.#generation) return;
        this.#loading.delete(p);
        this.#pages.set(p, r.items);
        this.total = r.total;
        this.onLoad();
      },
      (e) => {
        if (gen === this.#generation) this.#loading.delete(p);
        this.onError(e);
      },
    );
  }
}
