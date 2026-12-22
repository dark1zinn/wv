import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { NetworkMonitor, type NetworkTimers } from "../../../src/daemon/network.ts";
import type { NetworkView } from "../../../src/ipc/protocol.ts";

/** Timers that only fire when the test says so. */
class FakeTimers implements NetworkTimers {
  pending = new Map<number, { fn: () => void; ms: number }>();
  #id = 0;
  setTimeout(fn: () => void, ms: number) {
    this.pending.set(++this.#id, { fn, ms });
    return this.#id;
  }
  clearTimeout(h: unknown) {
    this.pending.delete(h as number);
  }
  /** Delays of the pending timers, oldest first. */
  delays() {
    return [...this.pending.values()].map((t) => t.ms);
  }
  /** Fire the timer with this delay. */
  fire(ms: number) {
    const e = [...this.pending].find(([, t]) => t.ms === ms);
    if (!e) throw new Error(`no ${ms} ms timer pending (${this.delays().join(", ")})`);
    this.pending.delete(e[0]);
    e[1].fn();
  }
}

type Answer = number | "error" | "hang";

function setup(answers: Answer[]) {
  const timers = new FakeTimers();
  const views: NetworkView[] = [];
  const changes: [boolean, number][] = [];
  const requests: { url: string; redirect: RequestInit["redirect"] }[] = [];
  let now = 1_000_000;
  const net = new NetworkMonitor({
    log: nullLogger,
    emit: (v) => void views.push(v),
    now: () => now,
    timers,
    fetch: async (url, init) => {
      requests.push({ url, redirect: init.redirect });
      const a = answers.shift() ?? "error";
      if (a === "error") throw new TypeError("Unable to connect");
      if (a === "hang") {
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        return promise;
      }
      return new Response(a === 204 ? null : "<html>log in</html>", {
        status: a,
        ...(a === 302 ? { headers: { location: "http://portal/" } } : {}),
      });
    },
  });
  net.onChange((online, since) => void changes.push([online, since]));
  net.start();
  return {
    net,
    timers,
    views,
    changes,
    requests,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

/** Let the probe's promise chain run. */
const settle = () => Bun.sleep(0);

describe("NetworkMonitor", () => {
  test("a failure while the probe answers 204 (one service down) stays online and asks once per burst", async () => {
    const s = setup([204, 204]);
    const results = await Promise.all([
      s.net.suspect(new Error("a")),
      s.net.suspect(new Error("b")),
    ]);
    expect(results).toEqual([true, true]);
    expect(s.requests).toEqual([
      { url: "https://www.youtube.com/generate_204", redirect: "manual" },
    ]);
    // Right after an answer, another failure doesn't probe again.
    expect(await s.net.suspect(new Error("c"))).toBe(true);
    expect(s.requests).toHaveLength(1);
    s.tick(10_000);
    expect(await s.net.suspect(new Error("d"))).toBe(true);
    expect(s.requests).toHaveLength(2);
    expect(s.net.online).toBe(true);
    expect(s.views).toEqual([]);
    expect(s.timers.delays()).toEqual([]);
  });

  test("a captive portal (a page or a redirect instead of 204) counts as offline", async () => {
    for (const status of [200, 302]) {
      const s = setup([status]);
      expect(await s.net.suspect(new Error("stream failed"))).toBe(false);
      expect(s.net.status()).toEqual({ online: false });
      expect(s.views).toEqual([{ online: false }]);
    }
  });

  test("a probe that never answers times out as offline", async () => {
    const s = setup(["hang"]);
    const r = s.net.suspect(new Error("x"));
    await settle();
    s.timers.fire(5000);
    expect(await r).toBe(false);
  });

  test("offline, it probes with backoff from 5 s to 60 s until an answer, then reports since when", async () => {
    const s = setup(["error", "error", "error", "error", "error", "error", 204]);
    expect(await s.net.suspect(new Error("x"))).toBe(false);
    // Later suspicions don't probe: it's known.
    expect(await s.net.suspect(new Error("y"))).toBe(false);
    expect(s.requests).toHaveLength(1);
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      // Only the next retry is pending (each probe's timeout timer is gone once it answered).
      const [ms] = s.timers.delays();
      delays.push(ms!);
      s.timers.fire(ms!);
      await settle();
    }
    expect(delays).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(s.net.online).toBe(true);
    expect(s.views).toEqual([{ online: false }, { online: true }]);
    // The outage counts from a minute before the failed probe: what failed then may have been the outage.
    expect(s.changes).toEqual([
      [false, 940_000],
      [true, 940_000],
    ]);
    expect(s.timers.delays()).toEqual([]);
  });

  test("close stops the offline probing", async () => {
    const s = setup(["error"]);
    await s.net.suspect(new Error("x"));
    expect(s.timers.delays()).toEqual([5000]);
    s.net.close();
    expect(s.timers.delays()).toEqual([]);
  });

  test("before start, suspicions don't probe", async () => {
    const timers = new FakeTimers();
    let fetched = 0;
    const net = new NetworkMonitor({
      log: nullLogger,
      emit: () => {},
      timers,
      fetch: async () => {
        fetched++;
        return new Response(null, { status: 204 });
      },
    });
    expect(await net.suspect(new Error("x"))).toBe(true);
    expect(fetched).toBe(0);
  });
});
