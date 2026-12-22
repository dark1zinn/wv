import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DBusConnection,
  DBusError,
  DBusErrors,
  parseAddress,
} from "../../../src/core/dbus/client.ts";
import {
  decodeMessage,
  encodeMessage,
  frameLength,
  MAX_MESSAGE,
  type Message,
  MessageType,
  marshal,
  parseSignature,
  unmarshal,
  Variant,
  WireError,
} from "../../../src/core/dbus/wire.ts";
import { busctlBin, dbusDaemonBin, type PrivateBus, startBus } from "../../fakes/dbus-daemon.ts";

const bytes = (...b: number[]) => new Uint8Array(b);

describe("marshal: hand-checked bytes", () => {
  const cases: [string, unknown[], number[]][] = [
    ["y", [0x12], [0x12]],
    ["yu", [1, 0x01020304], [1, 0, 0, 0, 4, 3, 2, 1]],
    ["yn", [1, -2], [1, 0, 0xfe, 0xff]],
    ["b", [true], [1, 0, 0, 0]],
    ["s", ["ab"], [2, 0, 0, 0, 0x61, 0x62, 0]],
    ["ys", [1, "a"], [1, 0, 0, 0, 1, 0, 0, 0, 0x61, 0]],
    ["yx", [1, -2n], [1, 0, 0, 0, 0, 0, 0, 0, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]],
    ["d", [1], [0, 0, 0, 0, 0, 0, 0xf0, 0x3f]],
    ["g", ["a{sv}"], [5, 0x61, 0x7b, 0x73, 0x76, 0x7d, 0]],
    ["o", ["/a"], [2, 0, 0, 0, 0x2f, 0x61, 0]],
    // Arrays pad to their element's alignment after the length, even when empty.
    ["ax", [[]], [0, 0, 0, 0, 0, 0, 0, 0]],
    ["ax", [[1n]], [8, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]],
    ["a{sy}", [{ a: 1 }], [7, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0x61, 0, 1]],
    ["y(yy)", [1, [2, 3]], [1, 0, 0, 0, 0, 0, 0, 0, 2, 3]],
    ["v", [new Variant("u", 5)], [1, 0x75, 0, 0, 5, 0, 0, 0]],
    // Dict entries inside an array of dicts: the inner array is 4-aligned, its entries 8-aligned.
    ["yaa{yy}", [1, [{}]], [1, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ];
  for (const [sig, values, want] of cases)
    test(`${sig} ${JSON.stringify(values, (_, v) => (typeof v === "bigint" ? `${v}n` : v))}`, () => {
      expect([...marshal(sig, values as never)]).toEqual(want);
    });

  test("a number for x/t is accepted when it is a safe integer", () => {
    expect([...marshal("t", [258])]).toEqual([2, 1, 0, 0, 0, 0, 0, 0]);
    expect(() => marshal("x", [2 ** 60])).toThrow(WireError);
    expect(() => marshal("t", [-1n])).toThrow(WireError);
  });

  test("values that do not fit are refused", () => {
    expect(() => marshal("y", [256])).toThrow(WireError);
    expect(() => marshal("i", [2 ** 31])).toThrow(WireError);
    expect(() => marshal("u", [1.5])).toThrow(WireError);
    expect(() => marshal("o", ["/a/"])).toThrow(WireError);
    expect(() => marshal("s", ["a\0b"])).toThrow(WireError);
    expect(() => marshal("v", [new Variant("ss", ["a", "b"])])).toThrow(WireError);
    expect(() => marshal("(ss)", [["a"]])).toThrow(WireError);
    expect(() => marshal("ss", ["a"])).toThrow(WireError);
  });
});

describe("unmarshal", () => {
  test("big-endian input", () => {
    expect(unmarshal("u", bytes(1, 2, 3, 4), false)).toEqual([0x01020304]);
    expect(unmarshal("yn", bytes(1, 0, 0xff, 0xfe), false)).toEqual([1, -2]);
    expect(unmarshal("x", bytes(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe), false)).toEqual([
      -2n,
    ]);
    expect(unmarshal("as", bytes(0, 0, 0, 6, 0, 0, 0, 1, 0x61, 0), false)).toEqual([["a"]]);
  });

  test("round trips every type MPRIS needs", () => {
    const sig = "ybnqiuxtdsogav(yv)a{sv}aa{sv}";
    const values = [
      255,
      true,
      -32768,
      65535,
      -2147483648,
      4294967295,
      -(2n ** 63n),
      2n ** 64n - 1n,
      -0.25,
      "héllo ✓",
      "/org/mpris/MediaPlayer2",
      "a{sv}",
      [new Variant("s", "x"), new Variant("ax", [1n, 2n])],
      [7, new Variant("(ib)", [-1, false])],
      new Map([
        ["mpris:length", new Variant("x", 180_000_000n)],
        ["xesam:artist", new Variant("as", ["A", "B"])],
        ["nested", new Variant("a{sv}", new Map([["k", new Variant("d", 0.5)]]))],
      ]),
      [new Map(), new Map([["a", new Variant("y", 1)]])],
    ];
    expect(unmarshal(sig, marshal(sig, values as never))).toEqual(values as never);
  });

  test("malformed input is refused", () => {
    expect(() => unmarshal("b", bytes(2, 0, 0, 0))).toThrow("invalid boolean");
    expect(() => unmarshal("u", bytes(1, 0, 0))).toThrow("truncated");
    expect(() => unmarshal("yu", bytes(1, 9, 0, 0, 1, 0, 0, 0))).toThrow("padding");
    expect(() => unmarshal("s", bytes(1, 0, 0, 0, 0xff, 0))).toThrow("UTF-8");
    expect(() => unmarshal("s", bytes(1, 0, 0, 0, 0x61, 1))).toThrow("NUL");
    expect(() => unmarshal("o", bytes(2, 0, 0, 0, 0x61, 0x61, 0))).toThrow("object path");
    expect(() => unmarshal("v", bytes(2, 0x73, 0x73, 0))).toThrow("variant");
    // An array whose length runs past the data.
    expect(() => unmarshal("ay", bytes(9, 0, 0, 0, 1))).toThrow("truncated");
    // An array whose length ends in the middle of an element.
    expect(() => unmarshal("au", bytes(2, 0, 0, 0, 1, 0, 0, 0))).toThrow(WireError);
    expect(() => unmarshal("y", bytes(1, 2))).toThrow("trailing");
  });
});

describe("signatures", () => {
  test("invalid ones are refused", () => {
    for (const bad of [
      "a",
      "(",
      "()",
      "(y",
      "a{vs}",
      "a{s}",
      "a{syy}",
      "{sy}",
      "z",
      `${"a".repeat(33)}y`,
    ])
      expect(() => parseSignature(bad), bad).toThrow(WireError);
    expect(parseSignature(`${"a".repeat(32)}y`)).toHaveLength(1);
    expect(parseSignature("a{sv}as")).toHaveLength(2);
  });
});

describe("messages", () => {
  // A big-endian signal path=/a interface=x.Y member=S signature=u body=[256], laid out by hand.
  const signal = bytes(
    0x42, 4, 0, 1, 0, 0, 0, 4, 0, 0, 0, 7, 0, 0, 0, 55,
    1, 1, 0x6f, 0, 0, 0, 0, 2, 0x2f, 0x61, 0, 0, 0, 0, 0, 0,
    2, 1, 0x73, 0, 0, 0, 0, 3, 0x78, 0x2e, 0x59, 0, 0, 0, 0, 0,
    3, 1, 0x73, 0, 0, 0, 0, 1, 0x53, 0, 0, 0, 0, 0, 0, 0,
    8, 1, 0x67, 0, 1, 0x75, 0, 0,
    0, 0, 1, 0,
  ); // prettier-ignore

  test("decodes a hand-built big-endian signal", () => {
    expect(frameLength(signal)).toBe(76);
    expect(decodeMessage(signal)).toEqual({
      type: MessageType.Signal,
      flags: 0,
      serial: 7,
      path: "/a",
      interface: "x.Y",
      member: "S",
      signature: "u",
      body: [256],
    });
  });

  test("round trips, and encodes the header the same way", () => {
    const m: Message = {
      type: MessageType.MethodCall,
      flags: 0,
      serial: 3,
      path: "/org/mpris/MediaPlayer2",
      interface: "org.freedesktop.DBus.Properties",
      member: "Set",
      destination: "org.mpris.MediaPlayer2.wv",
      signature: "ssv",
      body: ["org.mpris.MediaPlayer2.Player", "Volume", new Variant("d", 0.5)],
    };
    const wire = encodeMessage(m);
    expect(frameLength(wire)).toBe(wire.length);
    expect(decodeMessage(wire)).toEqual(m);
    // Little-endian re-encoding of the big-endian signal decodes to the same message.
    const again = encodeMessage(decodeMessage(signal));
    expect(again[0]).toBe(0x6c);
    expect(decodeMessage(again)).toEqual(decodeMessage(signal));
  });

  test("frameLength waits for 16 bytes and bounds the size", () => {
    expect(frameLength(signal.subarray(0, 15))).toBeNull();
    const huge = signal.slice(0, 16);
    new DataView(huge.buffer).setUint32(4, MAX_MESSAGE, false);
    expect(() => frameLength(huge)).toThrow("too large");
    expect(() => frameLength(bytes(0x41, ...new Array(15).fill(0)))).toThrow("endianness");
  });

  test("required header fields are checked both ways", () => {
    expect(() =>
      encodeMessage({
        type: MessageType.MethodReturn,
        flags: 0,
        serial: 1,
        signature: "",
        body: [],
      }),
    ).toThrow("required");
    // The signal without its MEMBER field: drop struct 3 and shrink the array length.
    const noMember = new Uint8Array([...signal.subarray(0, 48), ...signal.subarray(64)]);
    noMember[15] = 55 - 16;
    expect(() => decodeMessage(noMember)).toThrow("required");
  });
});

describe("parseAddress", () => {
  test("alternatives, keys and percent-escapes", () => {
    expect(
      parseAddress("unix:path=/tmp/a%20b,guid=0123;;unix:abstract=/tmp/dbus-x;tcp:host=h,port=1"),
    ).toEqual([
      { transport: "unix", params: { path: "/tmp/a b", guid: "0123" } },
      { transport: "unix", params: { abstract: "/tmp/dbus-x" } },
      { transport: "tcp", params: { host: "h", port: "1" } },
    ]);
  });

  test("malformed addresses throw", () => {
    for (const bad of ["unix", ":path=x", "unix:path", "unix:path=%zz", "unix:path=a,path=b"])
      expect(() => parseAddress(bad), bad).toThrow();
  });
});

describe("DBusConnection against a scripted server", () => {
  let dir: string;
  let server: Server;
  const sock = () => join(dir, "fake");

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "wv-dbus-fake-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Authenticates with `guid` and answers Hello with ":1.42", one byte per write. */
  const serve = (guid: string) => {
    server = createServer((s) => {
      let buf = Buffer.alloc(0);
      let begun = false;
      s.on("data", (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (!begun) {
          const text = buf.toString("latin1");
          if (text.includes("AUTH EXTERNAL ") && text.endsWith("\r\n") && !text.includes("BEGIN"))
            s.write(`OK ${guid}\r\n`);
          const at = text.indexOf("BEGIN\r\n");
          if (at < 0) return;
          begun = true;
          buf = buf.subarray(at + 7);
        }
        const n = frameLength(buf);
        if (n === null || buf.length < n) return;
        const hello = decodeMessage(buf.subarray(0, n));
        const reply = encodeMessage({
          type: MessageType.MethodReturn,
          flags: 0,
          serial: 1,
          replySerial: hello.serial,
          signature: "s",
          body: [":1.42"],
        });
        for (const b of reply) s.write(new Uint8Array([b]));
      });
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(sock(), resolve);
    return promise;
  };
  const stop = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    return promise;
  };

  test("reassembles a reply that arrives a byte at a time", async () => {
    await serve("abc");
    const conn = await DBusConnection.connect(`unix:path=${sock()},guid=abc`);
    expect(conn.uniqueName).toBe(":1.42");
    await conn.close();
    await stop();
  });

  test("refuses a server whose guid differs from the address", async () => {
    await serve("other");
    await expect(DBusConnection.connect(`unix:path=${sock()},guid=abc`)).rejects.toThrow("guid");
    await stop();
  });

  test("a missing socket fails; the next alternative is tried", async () => {
    await serve("abc");
    await expect(DBusConnection.connect(`unix:path=${join(dir, "none")}`)).rejects.toThrow();
    const conn = await DBusConnection.connect(`unix:path=${join(dir, "none")};unix:path=${sock()}`);
    expect(conn.uniqueName).toBe(":1.42");
    await conn.close();
    await stop();
  });
});

describe.skipIf(!dbusDaemonBin)("DBusConnection on a private dbus-daemon", () => {
  let dir: string;
  let bus: PrivateBus;
  let server: DBusConnection;
  let client: DBusConnection;
  const writes: unknown[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-dbus-"));
    bus = await startBus(dir);
    server = await DBusConnection.connect(bus.address);
    client = await DBusConnection.connect(bus.address);
    let level = 3n;
    server.export("/x/obj", [
      {
        name: "x.Test",
        methods: {
          Echo: { in: { a: "s", b: "x" }, out: { r: "(sx)" }, call: ([a, b]) => [[a!, b!]] },
          Fail: {
            call: () => {
              throw new DBusError("x.Test.Error.Nope", "nope");
            },
          },
          Crash: {
            call: () => {
              throw new Error("boom");
            },
          },
        },
        properties: {
          Level: {
            type: "x",
            get: () => level,
            set: (v) => {
              writes.push(v);
              level = v as bigint;
            },
          },
          Name: { type: "s", get: () => "n" },
        },
        signals: { Changed: { what: "s" } },
      },
    ]);
    expect(await server.requestName("x.test", 4)).toBe(1);
  });
  afterAll(async () => {
    await client?.close();
    await server?.close();
    await bus?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (member: string, iface: string, signature = "", body: never[] = []) =>
    client.call({
      destination: "x.test",
      path: "/x/obj",
      interface: iface,
      member,
      signature,
      body,
    });
  const errorName = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => (e instanceof DBusError ? e.errorName : String(e)),
    );

  test("method calls with replies and errors", async () => {
    expect(await call("Echo", "x.Test", "sx", ["hi", -5n] as never[])).toEqual([["hi", -5n]]);
    expect(await errorName(call("Echo", "x.Test", "s", ["hi"] as never[]))).toBe(
      DBusErrors.InvalidArgs,
    );
    expect(await errorName(call("Fail", "x.Test"))).toBe("x.Test.Error.Nope");
    expect(await errorName(call("Crash", "x.Test"))).toBe(DBusErrors.Failed);
    expect(await errorName(call("Nope", "x.Test"))).toBe(DBusErrors.UnknownMethod);
    expect(await errorName(call("Echo", "x.Other"))).toBe(DBusErrors.UnknownInterface);
    expect(
      await errorName(
        client.call({
          destination: "x.test",
          path: "/x/none",
          interface: "x.Test",
          member: "Echo",
        }),
      ),
    ).toBe(DBusErrors.UnknownObject);
    expect(await call("Ping", "org.freedesktop.DBus.Peer")).toEqual([]);
  });

  test("Properties: Get, GetAll, Set and their errors", async () => {
    const P = "org.freedesktop.DBus.Properties";
    expect(await call("Get", P, "ss", ["x.Test", "Level"] as never[])).toEqual([
      new Variant("x", 3n),
    ]);
    expect(await call("GetAll", P, "s", ["x.Test"] as never[])).toEqual([
      new Map([
        ["Level", new Variant("x", 3n)],
        ["Name", new Variant("s", "n")],
      ]),
    ]);
    await call("Set", P, "ssv", ["x.Test", "Level", new Variant("x", 9n)] as never[]);
    expect(writes).toEqual([9n]);
    const set = (name: string, v: Variant) =>
      errorName(call("Set", P, "ssv", ["x.Test", name, v] as never[]));
    expect(await set("Level", new Variant("s", "9"))).toBe(DBusErrors.InvalidArgs);
    expect(await set("Name", new Variant("s", "m"))).toBe(DBusErrors.PropertyReadOnly);
    expect(await set("Nope", new Variant("s", "m"))).toBe(DBusErrors.UnknownProperty);
    expect(await errorName(call("Get", P, "ss", ["x.Other", "Level"] as never[]))).toBe(
      DBusErrors.UnknownInterface,
    );
  });

  test("busctl sees the object: introspection, calls, properties", async () => {
    if (!busctlBin) return;
    const busctl = (...args: string[]) =>
      Bun.$`${busctlBin} --address=${bus.address} ${args}`.quiet().nothrow();
    const tree = await busctl("tree", "x.test");
    expect(tree.stdout.toString()).toContain("/x/obj");
    const intro = (await busctl("introspect", "x.test", "/x/obj")).stdout.toString();
    expect(intro).toMatch(/\.Echo\s+method\s+sx\s+\(sx\)/);
    expect(intro).toMatch(/\.Changed\s+signal\s+s/);
    expect(intro).toMatch(/\.Name\s+property\s+s\s+"n"/);
    expect(
      (
        await busctl("call", "x.test", "/x/obj", "x.Test", "Echo", "sx", "a b", "7")
      ).stdout.toString(),
    ).toBe('(sx) "a b" 7\n');
    const err = await busctl("call", "x.test", "/x/obj", "x.Test", "Nope");
    expect(err.exitCode).not.toBe(0);
  });

  test("signals reach a client with a match rule", async () => {
    await client.addMatch("type='signal',interface='x.Test'");
    const { promise, resolve } = Promise.withResolvers<unknown[]>();
    const off = client.onSignal((m) => m.member === "Changed" && resolve(m.body));
    server.emitSignal("/x/obj", "x.Test", "Changed", "s", ["level"]);
    expect(await promise).toEqual(["level"]);
    off();
  });

  test("abstract sockets and ; alternatives", async () => {
    const abstractDir = mkdtempSync(join(tmpdir(), "wv-dbus-abs-"));
    const abs = await startBus(abstractDir, `unix:abstract=${abstractDir}/bus`);
    try {
      expect(abs.address).toContain("unix:abstract=");
      const c = await DBusConnection.connect(`unix:path=${abstractDir}/none;${abs.address}`);
      expect(c.uniqueName).toStartWith(":");
      await c.close();
    } finally {
      await abs.stop();
      rmSync(abstractDir, { recursive: true, force: true });
    }
  });

  test("the bus going away closes the connection and fails pending calls", async () => {
    const otherDir = mkdtempSync(join(tmpdir(), "wv-dbus-gone-"));
    const other = await startBus(otherDir);
    try {
      const c = await DBusConnection.connect(other.address);
      const closed = Promise.withResolvers<Error | null>();
      c.onClose(closed.resolve);
      await other.stop();
      await closed.promise;
      expect(c.isClosed).toBe(true);
      expect(
        await errorName(
          c.call({ path: "/", member: "Ping", interface: "org.freedesktop.DBus.Peer" }),
        ),
      ).toBe(DBusErrors.Disconnected);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});
