import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { YoutubeHealth } from "../../../src/daemon/youtube-health.ts";

const MIN = 60_000;

function setup() {
  const changes: boolean[] = [];
  const clock = { now: 0 };
  const health = new YoutubeHealth({
    log: nullLogger,
    onChange: (f) => void changes.push(f),
    now: () => clock.now,
  });
  const fail = (id: string) => health.failure(id, new Error("Unable to extract"));
  return { health, changes, clock, fail };
}

describe("YoutubeHealth", () => {
  test("three videos failing within ten minutes is reported once, and so is the first that loads", () => {
    const { health, changes, fail } = setup();
    fail("a");
    expect(fail("b")).toBe(false);
    expect(health.failing).toBe(false);
    expect(fail("c")).toBe(true);
    expect(fail("d")).toBe(true);
    expect(changes).toEqual([true]);
    health.success();
    health.success();
    expect(changes).toEqual([true, false]);
    // It starts over.
    fail("e");
    expect(health.failing).toBe(false);
  });

  test("one video failing again and again says nothing about YouTube", () => {
    const { changes, fail } = setup();
    for (let i = 0; i < 5; i++) fail("a");
    expect(changes).toEqual([]);
  });

  test("failures more than ten minutes apart don't add up", () => {
    const { changes, clock, fail } = setup();
    fail("a");
    clock.now = 6 * MIN;
    fail("b");
    clock.now = 11 * MIN;
    fail("c");
    expect(changes).toEqual([]);
    clock.now = 12 * MIN;
    fail("d");
    expect(changes).toEqual([true]);
  });
});
