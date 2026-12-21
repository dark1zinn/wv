import { describe, expect, test } from "bun:test";
import { Queue } from "../../../src/daemon/queue.ts";

/** Deterministic rng cycling through values. */
const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length]!;
};
const ids = (q: Queue) => q.items.map((x) => x.trackId);

describe("Queue", () => {
  test("retarget follows a merged track everywhere, keeping the playing item", () => {
    const q = new Queue(seq(0.5));
    q.replace([1, 2, 3, 2], 1);
    const playing = q.current!.uid;
    q.setShuffle(true);
    q.remove([q.items.findIndex((x) => x.trackId === 3)]);
    expect(q.retarget(2, 9)).toBe(2);
    expect(q.current).toEqual({ uid: playing, trackId: 9 });
    expect(ids(q)).not.toContain(2);
    // Undo brings back the state before the remove, with the new id too; so does unshuffling.
    expect(q.undo()).toBe(true);
    expect(ids(q).sort()).toEqual([1, 3, 9, 9]);
    q.setShuffle(false);
    expect(q.serialize().trackIds).toEqual([1, 9, 3, 9]);
  });

  test("replace, navigation and repeat modes", () => {
    const q = new Queue();
    q.replace([1, 2, 3], 1);
    expect(q.current?.trackId).toBe(2);
    expect(q.peekNext(false)).toBe(2);
    q.jump(2);
    expect(q.peekNext(true)).toBeNull();
    q.repeat = "all";
    expect(q.peekNext(true)).toBe(0);
    q.repeat = "one";
    expect(q.peekNext(true)).toBe(2);
    // A manual skip ignores repeat-one.
    q.repeat = "one";
    expect(q.peekNext(false)).toBeNull();
    q.jump(0);
    q.repeat = "off";
    expect(q.peekPrev()).toBeNull();
  });

  test("insert next/end/index keeps the cursor on the same item", () => {
    const q = new Queue();
    q.replace([1, 2, 3], 1);
    q.insert([9], "next");
    expect(ids(q)).toEqual([1, 2, 9, 3]);
    q.insert([8], 0);
    expect(ids(q)).toEqual([8, 1, 2, 9, 3]);
    expect(q.current?.trackId).toBe(2);
    q.insert([7], "end");
    expect(ids(q).at(-1)).toBe(7);
  });

  test("inserting into an empty queue points at the first item", () => {
    const q = new Queue();
    q.insert([5, 6], "end");
    expect(q.index).toBe(0);
  });

  test("remove before, at and after the cursor", () => {
    const q = new Queue();
    q.replace([1, 2, 3, 4], 2);
    expect(q.remove([0])).toEqual({ removedCurrent: false });
    expect(q.current?.trackId).toBe(3);
    expect(q.remove([1])).toEqual({ removedCurrent: true });
    expect(q.current?.trackId).toBe(4);
    q.remove([0, 0, 99]);
    expect(ids(q)).toEqual([4]);
    q.remove([0]);
    expect(q.index).toBe(-1);
  });

  test("move keeps the current item current", () => {
    const q = new Queue();
    q.replace([1, 2, 3], 0);
    q.move(0, 2);
    expect(ids(q)).toEqual([2, 3, 1]);
    expect(q.current?.trackId).toBe(1);
  });

  test("shuffle only reorders upcoming items and unshuffle restores order", () => {
    const q = new Queue(seq(0));
    q.replace([1, 2, 3, 4, 5], 1);
    q.setShuffle(true);
    expect(ids(q).slice(0, 2)).toEqual([1, 2]);
    expect(ids(q).slice(2).sort()).toEqual([3, 4, 5]);
    expect(ids(q)).not.toEqual([1, 2, 3, 4, 5]);
    q.insert([9], "next");
    q.remove([ids(q).indexOf(4)]);
    q.setShuffle(false);
    expect(ids(q)).toEqual([1, 2, 9, 3, 5]);
    expect(q.current?.trackId).toBe(2);
  });

  test("replace with shuffle on starts with the chosen item", () => {
    const q = new Queue(seq(0.5));
    q.setShuffle(true);
    q.replace([1, 2, 3, 4], 2);
    expect(q.index).toBe(0);
    expect(q.current?.trackId).toBe(3);
    q.setShuffle(false);
    expect(ids(q)).toEqual([1, 2, 3, 4]);
    expect(q.current?.trackId).toBe(3);
  });

  test("undo and redo restore items and cursor", () => {
    const q = new Queue();
    q.replace([1, 2], 0);
    q.insert([3], "end");
    q.remove([0]);
    expect(ids(q)).toEqual([2, 3]);
    q.undo();
    expect(ids(q)).toEqual([1, 2, 3]);
    q.undo();
    expect(ids(q)).toEqual([1, 2]);
    q.redo();
    expect(ids(q)).toEqual([1, 2, 3]);
    q.insert([4], "end");
    expect(q.canRedo).toBe(false);
  });

  test("navigation is not an undoable edit", () => {
    const q = new Queue();
    q.replace([1, 2], 0);
    q.jump(1);
    q.undo();
    expect(ids(q)).toEqual([]);
  });

  test("serialize/restore round-trips shuffle state", () => {
    const q = new Queue(seq(0));
    q.replace([1, 2, 3, 4], 0);
    q.setShuffle(true);
    q.repeat = "all";
    const r = Queue.restore({ ...q.serialize(), repeat: q.repeat });
    expect(ids(r)).toEqual(ids(q));
    expect(r.shuffle).toBe(true);
    expect(r.repeat).toBe("all");
    r.setShuffle(false);
    expect(ids(r)).toEqual([1, 2, 3, 4]);
  });

  test("restore ignores a corrupt shuffle order", () => {
    const r = Queue.restore({ trackIds: [1, 2], index: 5, original: [0, 9], repeat: "off" });
    expect(r.shuffle).toBe(false);
    expect(r.index).toBe(1);
  });
});
