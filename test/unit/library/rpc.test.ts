import { expect, test } from "bun:test";
import { createWorkerClient, serveWorker, Transfer } from "../../../src/workers/rpc.ts";

type Api = {
  add: { params: { a: number; b: number }; result: number };
  fail: { params: null; result: never };
  count: { params: { n: number }; result: string };
  bytes: { params: { size: number }; result: ArrayBuffer };
};
type Events = { tick: number };

function pair() {
  const { port1, port2 } = new MessageChannel();
  serveWorker<Api, Events>(
    {
      add: ({ a, b }) => a + b,
      fail: async () => {
        throw new Error("boom");
      },
      count: ({ n }, emit) => {
        for (let i = 1; i <= n; i++) emit("tick", i);
        return "done";
      },
      bytes: ({ size }) => {
        const buf = new ArrayBuffer(size);
        return new Transfer(buf, [buf]);
      },
    },
    port2,
  );
  const client = createWorkerClient<Api, Events>(port1);
  return { client, close: () => (port1.close(), port2.close()) };
}

test("calls resolve with handler results, concurrently", async () => {
  const { client, close } = pair();
  const results = await Promise.all([
    client.call("add", { a: 1, b: 2 }),
    client.call("add", { a: 10, b: 20 }),
  ]);
  expect(results).toEqual([3, 30]);
  expect((await client.call("bytes", { size: 8 })).byteLength).toBe(8);
  close();
});

test("handler errors reject the call", async () => {
  const { client, close } = pair();
  await expect(client.call("fail", null)).rejects.toThrow("boom");
  close();
});

test("unknown methods reject", async () => {
  const { port1, port2 } = new MessageChannel();
  serveWorker<Api, Events>(
    { add: () => 0, fail: () => 0 as never, count: () => "", bytes: () => new ArrayBuffer(0) },
    port2,
  );
  const client = createWorkerClient<{ nope: { params: null; result: null } }>(port1);
  await expect(client.call("nope", null)).rejects.toThrow("unknown method nope");
  port1.close();
  port2.close();
});

test("events arrive before the result and can be unsubscribed", async () => {
  const { client, close } = pair();
  const seen: number[] = [];
  const off = client.onEvent((e) => seen.push(e.data));
  expect(await client.call("count", { n: 3 })).toBe("done");
  expect(seen).toEqual([1, 2, 3]);
  off();
  await client.call("count", { n: 2 });
  expect(seen).toEqual([1, 2, 3]);
  close();
});
