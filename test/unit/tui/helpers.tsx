import { testRender } from "@opentui/solid";
import { connect, type RpcClient } from "../../../src/ipc/client.ts";
import { App } from "../../../src/tui/app.tsx";
import type { KeymapName } from "../../../src/tui/keymap/index.ts";
import { Store, type StoreDeps } from "../../../src/tui/store/index.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import { type FakeDaemon, type FakeDaemonOptions, startFakeDaemon } from "../../fakes/daemon.ts";
import { FIXTURE_NOW } from "../../fixtures/tui/library.ts";

/** A manual clock and timer queue for toast lifetimes and keymap timeouts. */
export class FakeClock {
  t = FIXTURE_NOW;
  #timers: { at: number; fn: () => void; id: number }[] = [];
  #id = 0;
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const id = ++this.#id;
    this.#timers.push({ at: this.t + ms, fn, id });
    return () => {
      this.#timers = this.#timers.filter((x) => x.id !== id);
    };
  };
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.#timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

export interface Harness {
  fake: FakeDaemon;
  client: RpcClient;
  store: Store;
  clock: FakeClock;
  exits: { code: number; message: string }[];
  close(): void;
}

/** A store connected to a fresh fake daemon (unicode icons, wave theme, fixed clock), started and loaded. */
export async function storeWithFake(
  opts: {
    width?: number;
    height?: number;
    keymap?: KeymapName;
    seed?: FakeDaemonOptions["seed"];
    deps?: Partial<StoreDeps>;
    /** Wrap the store's client (delay or rewrite calls). */
    client?: (c: RpcClient) => StoreDeps["client"];
  } = {},
): Promise<Harness> {
  const fake = await startFakeDaemon({
    seed: (s) => {
      s.config.ui.icons = "unicode";
      s.config.ui.keymap = opts.keymap ?? "default";
      opts.seed?.(s);
    },
  });
  const client = await connect({ socket: fake.socket, client: "tui" });
  const clock = new FakeClock();
  const exits: Harness["exits"] = [];
  const config = structuredClone(fake.state.config);
  const store = new Store({
    client: opts.client ? opts.client(client) : client,
    config,
    theme: builtinTheme("wave"),
    loadTheme: async (n) => builtinTheme(n === "auto" ? "wave" : (n as "wave")),
    loadOverrides: async () => ({ problems: [] }),
    exit: (code, message) => exits.push({ code, message }),
    width: opts.width ?? 120,
    height: opts.height ?? 36,
    now: clock.now,
    setTimer: clock.setTimer,
    ...opts.deps,
  });
  await store.start();
  await store.idle();
  return {
    fake,
    client,
    store,
    clock,
    exits,
    close() {
      store.dispose();
      client.close();
      fake.close();
    },
  };
}

/** Render the App for `store` at W×H; returns the renderer once the data the first paint asked for is in. */
export async function renderFrame(store: Store, W: number, H: number) {
  store.resize(W, H);
  const t = await testRender(() => <App store={store} />, { width: W, height: H });
  await t.renderOnce();
  // Paged views fetch on paint; let those land and paint again.
  await store.idle();
  await t.renderOnce();
  return t;
}
