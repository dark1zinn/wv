import { type FSWatcher, statSync, watch } from "node:fs";
import type { Logger } from "../core/log.ts";
import { createWorkerClient } from "../workers/rpc.ts";
import type { ScanApi, ScanEvents } from "../workers/scan.ts";

/** Local library scanning (PLAN §6.2): runs the `scan` worker, single-flight, plus a debounced fs watcher. */

export interface ScanResult {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: { path: string; message: string }[];
  durationMs: number;
}

export type ScanProgress = { scanned: number; total: number };

interface Run {
  full: boolean;
  listeners: Set<(p: ScanProgress) => void>;
  promise: Promise<ScanResult>;
  resolve(r: ScanResult): void;
  reject(e: unknown): void;
}

const WATCH_DEBOUNCE_MS = 2000;

export class Library {
  #opts: { dbFile: string; root: string; ffprobePath: string; log: Logger };
  #log: Logger;
  #current: Run | null = null;
  /** A full scan requested while an incremental one runs. */
  #queued: Run | null = null;
  #worker: Worker | null = null;
  #watcher: FSWatcher | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(opts: { dbFile: string; root: string; ffprobePath: string; log: Logger }) {
    this.#opts = opts;
    this.#log = opts.log.child({ component: "library" });
  }

  /** Joins a running scan; a full request during an incremental scan queues one full run after it. */
  scan(opts: { full?: boolean; onProgress?: (p: ScanProgress) => void } = {}): Promise<ScanResult> {
    if (this.#closed) return Promise.reject(new Error("library closed"));
    const full = opts.full ?? false;
    let run: Run;
    if (!this.#current) {
      run = this.#current = newRun(full);
      this.#start(run);
    } else if (full && !this.#current.full) {
      run = this.#queued ??= newRun(true);
    } else {
      run = this.#current;
    }
    if (opts.onProgress) run.listeners.add(opts.onProgress);
    return run.promise;
  }

  #start(run: Run): void {
    this.#exec(run)
      .then(run.resolve, run.reject)
      .finally(() => {
        const next = this.#queued;
        this.#queued = null;
        this.#current = next;
        if (!next) return;
        if (this.#closed) next.reject(new Error("library closed"));
        else this.#start(next);
      });
  }

  async #exec(run: Run): Promise<ScanResult> {
    const started = performance.now();
    const { dbFile, root, ffprobePath } = this.#opts;
    const zero = { added: 0, updated: 0, removed: 0, unchanged: 0, errors: [] };
    let isDir = false;
    try {
      isDir = statSync(root).isDirectory();
    } catch {
      // Missing root: nothing to scan.
    }
    if (!isDir) {
      this.#log.debug("library root missing; nothing to scan", { root });
      return { ...zero, durationMs: Math.round(performance.now() - started) };
    }

    const worker = new Worker(new URL("../workers/scan.ts", import.meta.url));
    this.#worker = worker;
    try {
      const client = createWorkerClient<ScanApi, ScanEvents>(worker);
      client.onEvent((e) => {
        if (e.event === "progress") for (const cb of run.listeners) cb(e.data);
        else this.#log[e.data.level](e.data.msg, e.data.fields);
      });
      const counts = await client.call("scan", { dbFile, root, ffprobePath, full: run.full });
      const result = { ...counts, durationMs: Math.round(performance.now() - started) };
      this.#log.info("library scanned", {
        root,
        full: run.full,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        unchanged: result.unchanged,
        errors: result.errors.length,
        durationMs: result.durationMs,
      });
      return result;
    } finally {
      this.#worker = null;
      worker.terminate();
    }
  }

  /** Incremental rescan 2 s after the last change under the root. A missing root is not watched. */
  watch(onScanned: (r: ScanResult) => void): void {
    if (this.#closed || this.#watcher) return;
    const fire = () => {
      this.#timer = undefined;
      // A change during a running scan may have been missed by it; wait for it to finish, then rescan.
      if (this.#current) {
        this.#timer = setTimeout(fire, WATCH_DEBOUNCE_MS);
        return;
      }
      this.scan().then(onScanned, (e: unknown) => {
        if (!this.#closed) this.#log.warn("library rescan failed", { error: String(e) });
      });
    };
    try {
      this.#watcher = watch(this.#opts.root, { recursive: true }, () => {
        clearTimeout(this.#timer);
        this.#timer = setTimeout(fire, WATCH_DEBOUNCE_MS);
      });
    } catch (e) {
      this.#log.debug("not watching library root", { root: this.#opts.root, error: String(e) });
      return;
    }
    this.#watcher.on("error", (e) => {
      this.#log.warn("library watcher failed", { error: String(e) });
      this.#watcher?.close();
      this.#watcher = null;
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#watcher?.close();
    this.#watcher = null;
    this.#worker?.terminate();
    const pending = [this.#current?.promise, this.#queued?.promise];
    await Promise.allSettled(pending);
  }
}

function newRun(full: boolean): Run {
  const { promise, resolve, reject } = Promise.withResolvers<ScanResult>();
  return { full, listeners: new Set(), promise, resolve, reject };
}
