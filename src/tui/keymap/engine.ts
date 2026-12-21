import { ACTIONS } from "./actions.ts";
import { HAS_COUNTS, type ResolvedTable, resolveTable, startsWith } from "./tables.ts";
import type {
  ActionId,
  Binding,
  Dispatch,
  EngineState,
  Key,
  KeymapName,
  KeymapOverrides,
  Layer,
  Mode,
  WhichKey,
} from "./types.ts";

/** Which-key appears this long after a prefix key (PLAN §17.4). */
export const WHICH_KEY_DELAY_MS = 300;
/** A pending prefix is dropped after this long without a key (PLAN §17.4). */
export const PENDING_EXPIRY_MS = 2500;

/** Schedules `fn` after `ms`; returns a cancel function. Injected so tests can drive time. */
export type SetTimer = (fn: () => void, ms: number) => () => void;

export interface EngineOptions {
  keymap: KeymapName;
  overrides?: KeymapOverrides;
  /** vim leader; wins over the override file's `leader`. */
  leader?: Key;
  now?: () => number;
  setTimer?: SetTimer;
  onChange?: (s: EngineState) => void;
}

export interface TableEntry {
  keys: Key[];
  action: ActionId;
  description: string;
  /** `visual` entries only fire in VISUAL/SELECT. */
  layer: Layer;
}

const defaultSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

const seqId = (keys: readonly Key[]) => keys.join(" ");

/**
 * Turns normalized keys into actions for NORMAL, VISUAL and SELECT (DemoSpec §7.1): Esc clears a pending
 * prefix or count first, vim digits build a count (`0` only continues one), selection-mode keys act at once and
 * return to NORMAL, prefixes wait for more keys (which-key after 300 ms, dropped after 2.5 s), and unbound keys
 * set a mode-line hint. INSERT and COMMAND keys belong to the shell's input components.
 */
export class KeymapEngine {
  readonly #now: () => number;
  readonly #setTimer: SetTimer;
  readonly #onChange: ((s: EngineState) => void) | undefined;
  readonly #leaderArg: Key | undefined;
  #table!: ResolvedTable;
  /** Sequence → binding; the first binding of a sequence wins (validation reports duplicates). */
  #normal = new Map<string, Binding>();
  #visual = new Map<string, Binding>();
  /** Every strict prefix of a normal binding. */
  #prefixes = new Set<string>();
  #mode: Mode = "NORMAL";
  #pending: Key[] = [];
  #count = "";
  #whichKey: WhichKey | null = null;
  #hint: string | null = null;
  #pendingAt = 0;
  #cancelTimers: (() => void)[] = [];
  #state!: EngineState;

  constructor(opts: EngineOptions) {
    this.#now = opts.now ?? Date.now;
    this.#setTimer = opts.setTimer ?? defaultSetTimer;
    this.#onChange = opts.onChange;
    this.#leaderArg = opts.leader;
    this.#load(opts.keymap, opts.overrides);
    this.#state = this.#snapshot();
  }

  get state(): EngineState {
    return this.#state;
  }

  get keymap(): KeymapName {
    return this.#table.name;
  }

  /** The vim leader in effect; undefined for default and helix. */
  get leader(): Key | undefined {
    return this.#table.leader;
  }

  /** Switch keymap (Settings / palette): rebuilds the bindings and returns to NORMAL (DemoSpec §3.9). */
  setKeymap(name: KeymapName, overrides?: KeymapOverrides): void {
    this.#load(name, overrides);
    this.#mode = "NORMAL";
    this.#clearPending();
    this.#hint = null;
    this.#emit();
  }

  setMode(m: Mode): void {
    if (m === this.#mode) return;
    this.#mode = m;
    this.#clearPending();
    this.#emit();
  }

  /** Feed one key in NORMAL, VISUAL or SELECT. Returns the dispatched actions (zero or one). */
  feed(key: Key): Dispatch[] {
    if (this.#mode === "INSERT" || this.#mode === "COMMAND") return [];
    this.#hint = null;
    // Timers can be late (a busy event loop); the clock is the authority on expiry.
    if (this.#pending.length > 0 && this.#now() - this.#pendingAt >= PENDING_EXPIRY_MS)
      this.#clearPending();

    if (key === "Esc" && (this.#pending.length > 0 || this.#count !== "")) {
      this.#clearPending();
      this.#emit();
      return [];
    }
    if (
      HAS_COUNTS[this.#table.name] &&
      this.#pending.length === 0 &&
      /^[0-9]$/.test(key) &&
      (key !== "0" || this.#count !== "")
    ) {
      this.#count += key;
      this.#emit();
      return [];
    }
    const count = this.#count === "" ? 1 : Number(this.#count);
    if ((this.#mode === "VISUAL" || this.#mode === "SELECT") && this.#pending.length === 0) {
      const b = this.#visual.get(key);
      if (b) {
        this.#clearPending();
        this.#mode = "NORMAL";
        this.#emit();
        return [{ action: b.action, count, endsSelection: true }];
      }
    }

    const seq = [...this.#pending, key];
    const id = seqId(seq);
    const b = this.#normal.get(id);
    if (b) {
      this.#clearPending();
      this.#emit();
      return [{ action: b.action, count }];
    }
    if (this.#prefixes.has(id)) {
      this.#cancel();
      this.#pending = seq;
      this.#pendingAt = this.#now();
      this.#cancelTimers = [
        this.#setTimer(() => {
          this.#whichKey = this.#buildWhichKey(seq);
          this.#emit();
        }, WHICH_KEY_DELAY_MS),
        this.#setTimer(() => {
          this.#clearPending();
          this.#emit();
        }, PENDING_EXPIRY_MS),
      ];
      this.#emit();
      return [];
    }
    this.#clearPending();
    this.#hint = `${id} isn’t bound in the ${this.#table.name} keymap — press ? for help`;
    this.#emit();
    return [];
  }

  /** Key sequences bound to `action`, NORMAL bindings first (palette key display, help). */
  bindingsFor(action: ActionId): Key[][] {
    const out: Key[][] = [];
    const seen = new Set<string>();
    for (const b of [...this.#table.normal, ...this.#table.visual]) {
      const id = seqId(b.keys);
      if (b.action !== action || seen.has(id)) continue;
      seen.add(id);
      out.push(b.keys);
    }
    return out;
  }

  /** The raw table for the help overlay: shared keys first, duplicates (`+` and `=`) kept. */
  table(): TableEntry[] {
    const entry = (layer: Layer) => (b: Binding) => ({
      keys: b.keys,
      action: b.action,
      description: b.desc ?? ACTIONS[b.action].description,
      layer,
    });
    return [...this.#table.normal.map(entry("normal")), ...this.#table.visual.map(entry("visual"))];
  }

  /** Cancel pending timers (TUI shutdown). */
  dispose(): void {
    this.#cancel();
  }

  #load(name: KeymapName, overrides: KeymapOverrides | undefined): void {
    this.#table = resolveTable(name, overrides, this.#leaderArg);
    this.#normal = new Map();
    this.#prefixes = new Set();
    for (const b of this.#table.normal) {
      const id = seqId(b.keys);
      if (!this.#normal.has(id)) this.#normal.set(id, b);
      for (let i = 1; i < b.keys.length; i++) this.#prefixes.add(seqId(b.keys.slice(0, i)));
    }
    this.#visual = new Map();
    for (const b of this.#table.visual) {
      const [k] = b.keys;
      if (b.keys.length === 1 && k !== undefined && !this.#visual.has(k)) this.#visual.set(k, b);
    }
  }

  #buildWhichKey(prefix: Key[]): WhichKey {
    const items: WhichKey["items"] = [];
    const seen = new Set<Key>();
    for (const b of this.#table.normal) {
      const next = b.keys[prefix.length];
      if (next === undefined || seen.has(next) || !startsWith(b.keys, prefix)) continue;
      seen.add(next);
      const exact = this.#normal.get(seqId([...prefix, next]));
      items.push({
        key: next,
        label: exact
          ? (exact.desc ?? ACTIONS[exact.action].description)
          : `+${this.#groupName(next)}`,
      });
    }
    return { prefix, name: this.#groupName(prefix[prefix.length - 1] as Key), items };
  }

  /** Which-key title names (DemoSpec §4.2). */
  #groupName(k: Key): string {
    if (k === this.#table.leader) return "leader";
    switch (k) {
      case "g":
        return "goto";
      case "Space":
        return "space menu";
      case "d":
        return "delete";
      case "y":
        return "yank";
      default:
        return "more";
    }
  }

  #cancel(): void {
    for (const c of this.#cancelTimers) c();
    this.#cancelTimers = [];
  }

  #clearPending(): void {
    this.#cancel();
    this.#pending = [];
    this.#count = "";
    this.#whichKey = null;
  }

  #snapshot(): EngineState {
    return {
      mode: this.#mode,
      pending: this.#pending,
      count: this.#count,
      whichKey: this.#whichKey,
      hint: this.#hint,
    };
  }

  #emit(): void {
    this.#state = this.#snapshot();
    this.#onChange?.(this.#state);
  }
}
