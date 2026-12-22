import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliContext } from "../../../src/cli/context.ts";
import { connectIfRunning } from "../../../src/cli/daemon-client.ts";
import { createLogger, nullLogger } from "../../../src/core/log.ts";
import { PROTOCOL } from "../../../src/core/version.ts";
import { type Handlers, RpcServer } from "../../../src/daemon/server.ts";
import { connectOrStart, DaemonUnavailableError } from "../../../src/ipc/autostart.ts";
import { connect, ProtocolMismatchError } from "../../../src/ipc/client.ts";
import { RpcError } from "../../../src/ipc/errors.ts";
import { FrameTooLargeError, LineDecoder, Outbox } from "../../../src/ipc/framing.ts";
import type { PlayerSnapshot } from "../../../src/ipc/protocol.ts";

const enc = new TextEncoder();

describe("LineDecoder", () => {
  test("splits lines across chunk boundaries, including split UTF-8", () => {
    const d = new LineDecoder();
    const bytes = enc.encode('{"a":"é"}\n{"b":1}\n\n{"c"');
    expect(d.push(bytes.slice(0, 8))).toEqual([]);
    expect(d.push(bytes.slice(8))).toEqual(['{"a":"é"}', '{"b":1}']);
    expect(d.push(enc.encode(":2}\n"))).toEqual(['{"c":2}']);
  });

  test("rejects oversized messages, even before the newline arrives", () => {
    const d = new LineDecoder(16);
    expect(() => d.push(enc.encode(`${"x".repeat(17)}\n`))).toThrow(FrameTooLargeError);
    expect(() => new LineDecoder(16).push(enc.encode("y".repeat(40)))).toThrow(FrameTooLargeError);
  });
});

test("Outbox resumes partial writes at the right byte, mid-character", () => {
  const out = new Outbox();
  const sent: number[] = [];
  // A socket that takes 3 bytes per write: "é" (2 bytes) and "漢" (3 bytes) straddle write boundaries.
  const socket = {
    write(data: Uint8Array) {
      const n = Math.min(3, data.length);
      sent.push(...data.subarray(0, n));
      return n;
    },
  };
  out.push('{"t":"Café 漢字"}\n');
  out.push('{"t":"ü"}\n');
  while (out.size > 0) out.flush(socket);
  expect(new TextDecoder().decode(new Uint8Array(sent))).toBe('{"t":"Café 漢字"}\n{"t":"ü"}\n');
});

const snapshot: PlayerSnapshot = {
  status: "stopped",
  track: null,
  positionMs: 0,
  durationMs: null,
  volume: 70,
  muted: false,
  shuffle: false,
  repeat: "off",
  index: -1,
  queueLength: 0,
  engine: "mpv",
  stream: null,
  sampledAt: 0,
};

function handlers(over: Partial<Handlers> = {}): Handlers {
  const unused = () => {
    throw new Error("unused in this test");
  };
  const base = {
    "system.hello": () => ({ daemonVersion: "t", protocol: PROTOCOL, pid: 1, capabilities: [] }),
    "events.subscribe": (p: { topics: string[] }, conn: { topics: Set<string> }) => {
      for (const t of p.topics) conn.topics.add(t);
      return { topics: [...conn.topics] };
    },
    "player.state": () => snapshot,
  };
  return new Proxy({ ...base, ...over } as Handlers, {
    get: (t, k) => (t as Record<string, unknown>)[k as string] ?? unused,
  });
}

let servers: RpcServer[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

function serve(h: Handlers) {
  const dir = mkdtempSync(join(tmpdir(), "wv-ipc-"));
  const server = new RpcServer(join(dir, "wvd.sock"), h, nullLogger);
  server.listen();
  servers.push(server);
  return { server, dir, socket: server.socketPath };
}

describe("RpcServer + client", () => {
  test("handshake, calls, notifications and a private socket", async () => {
    const { server, socket } = serve(handlers());
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    const c = await connect({ socket, client: "cli" });
    expect(c.hello.protocol).toBe(PROTOCOL);
    expect(await c.call("player.state", {})).toEqual(snapshot);

    const got: [string, unknown][] = [];
    const { promise, resolve } = Promise.withResolvers<void>();
    await c.subscribe(["toast"], (topic, params) => {
      got.push([topic, params]);
      resolve();
    });
    server.broadcast("player.state", snapshot); // not subscribed: must not arrive
    server.broadcast("toast", { level: "info", text: "hi" });
    await promise;
    expect(got).toEqual([["toast", { level: "info", text: "hi" }]]);
    c.close();
    await c.closed;
  });

  test("invalid params and unknown methods become RPC errors", async () => {
    const { socket } = serve(handlers());
    const c = await connect({ socket, client: "cli" });
    await expect(c.call("player.seek", { ms: -5 })).rejects.toMatchObject({ code: -32602 });
    // @ts-expect-error unknown method
    await expect(c.call("nope.nope", {})).rejects.toMatchObject({ code: -32601 });
    c.close();
  });

  test("handler RpcErrors keep their code and data", async () => {
    const { socket } = serve(
      handlers({
        "player.state": () => {
          throw new RpcError(-32005, "mpv not found", { name: "mpv" });
        },
      }),
    );
    const c = await connect({ socket, client: "cli" });
    await expect(c.call("player.state", {})).rejects.toMatchObject({
      code: -32005,
      data: { name: "mpv" },
    });
    c.close();
  });

  test("a newer daemon protocol is reported to the client", async () => {
    const { socket } = serve(
      handlers({
        "system.hello": () => ({
          daemonVersion: "9",
          protocol: PROTOCOL + 1,
          pid: 1,
          capabilities: [],
        }),
      }),
    );
    await expect(connect({ socket, client: "cli" })).rejects.toBeInstanceOf(ProtocolMismatchError);
  });

  test("a daemon leaving for this newer client counts as not running, for daemon status, stop and restart", async () => {
    const { socket, server } = serve(
      handlers({
        "system.hello": () => {
          setTimeout(() => server.close(), 50);
          return {
            daemonVersion: "0.0.1",
            protocol: PROTOCOL - 1,
            pid: 1,
            capabilities: [],
            restarting: true,
          };
        },
      }),
    );
    const ctx = { globals: { socket }, paths: { socket } } as unknown as CliContext;
    expect(await connectIfRunning(ctx)).toBeNull();
    expect(existsSync(socket)).toBe(false);
  });

  test("large multibyte results survive partial socket writes", async () => {
    // ~900 KB of 2- and 3-byte characters: far beyond a unix socket buffer, so writes come back partial.
    const label = "Café Tacvba — 漢字 ".repeat(40_000).slice(0, 300_000);
    const { socket } = serve(
      handlers({
        "library.search": () => ({
          hits: [{ kind: "track", source: "local", id: 1, label, score: 1 }],
        }),
      }),
    );
    const c = await connect({ socket, client: "cli" });
    const { hits } = await c.call("library.search", { q: "x" });
    expect(hits[0]?.label).toBe(label);
    c.close();
  });

  test("methods before system.hello are refused", async () => {
    const { socket } = serve(handlers());
    const { promise, resolve } = Promise.withResolvers<string>();
    const s = await Bun.connect({
      unix: socket,
      socket: { data: (_s, d) => resolve(d.toString()) },
    });
    s.write('{"jsonrpc":"2.0","id":1,"method":"player.state"}\n');
    expect(JSON.parse(await promise)).toMatchObject({ id: 1, error: { code: -32600 } });
    s.end();
  });
});

describe("connectOrStart", () => {
  const base = (dir: string) => ({
    socket: join(dir, "wvd.sock"),
    client: "cli" as const,
    lockFile: join(dir, "wvd.lock"),
    logFile: join(dir, "log", "wvd.log"),
  });

  test("--no-daemon fails fast when nothing listens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-auto-"));
    await expect(
      connectOrStart({ ...base(dir), autostart: false, daemonArgv: ["false"] }),
    ).rejects.toBeInstanceOf(DaemonUnavailableError);
  });

  test("starts the daemon command and connects once it listens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-auto-"));
    const o = base(dir);
    // A stand-in daemon: a Bun script serving system.hello on the socket.
    const script = join(dir, "fake-daemon.ts");
    writeFileSync(
      script,
      `Bun.listen({ unix: ${JSON.stringify(o.socket)}, socket: { data(s, d) {
        const req = JSON.parse(d.toString().trim());
        s.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { daemonVersion: "fake", protocol: ${PROTOCOL}, pid: process.pid, capabilities: [] } }) + "\\n");
      } } });
      setTimeout(() => process.exit(0), 5000);`,
    );
    const c = await connectOrStart({
      ...o,
      autostart: true,
      daemonArgv: [process.execPath, script],
    });
    expect(c.hello.daemonVersion).toBe("fake");
    expect(await Bun.file(o.lockFile).exists()).toBe(false);
    process.kill(c.hello.pid);
    c.close();
  });

  test("a stale lock from a dead process doesn't block startup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-auto-"));
    const o = base(dir);
    writeFileSync(o.lockFile, "2147483646");
    await expect(
      connectOrStart({
        ...o,
        autostart: true,
        daemonArgv: [process.execPath, "-e", "process.exit(0)"],
        startTimeoutMs: 300,
      }),
    ).rejects.toBeInstanceOf(DaemonUnavailableError);
    expect(await Bun.file(o.lockFile).exists()).toBe(false);
  });
});

test("a failing request is logged by its method, never with what it carried", async () => {
  const lines: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "wv-ipc-log-"));
  const server = new RpcServer(
    join(dir, "wvd.sock"),
    {
      "system.hello": () => ({ daemonVersion: "0", protocol: PROTOCOL, pid: 1, capabilities: [] }),
      "providers.login.begin": () => {
        throw new Error("the pasted cookies are incomplete");
      },
    } as unknown as Handlers,
    createLogger({ sinks: [{ write: (l) => void lines.push(l) }] }),
  );
  server.listen();
  const c = await connect({ socket: join(dir, "wvd.sock"), client: "cli" });
  const params = { provider: "ytmusic", method: "paste", env: {}, text: "x=canary-value" };
  await expect(c.call("providers.login.begin", params as never)).rejects.toThrow("incomplete");
  c.close();
  server.close();
  const failed = lines.filter((l) => l.includes("handler failed"));
  expect(failed).toHaveLength(1);
  expect(JSON.parse(failed[0]!)).toMatchObject({ method: "providers.login.begin" });
  expect(lines.join("")).not.toContain("canary");
});

test("a connection from another user is closed before it can ask anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wv-ipc-uid-"));
  const lines: string[] = [];
  let calls = 0;
  const server = new RpcServer(
    join(dir, "wvd.sock"),
    handlers({
      "system.hello": () => {
        calls++;
        return { daemonVersion: "t", protocol: PROTOCOL, pid: 1, capabilities: [] };
      },
    }),
    createLogger({ sinks: [{ write: (l) => void lines.push(l) }] }),
    process.getuid!() + 1,
  );
  servers.push(server);
  server.listen();
  await expect(connect({ socket: server.socketPath, client: "cli" })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", uid: process.getuid!() });
});
