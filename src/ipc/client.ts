import type { Socket } from "bun";
import * as v from "valibot";
import { PROTOCOL, VERSION } from "../core/version.ts";
import { RpcError } from "./errors.ts";
import { encodeFrame, LineDecoder } from "./framing.ts";
import type { HelloResult, Result } from "./protocol.ts";
import type { Method, Params, Topic } from "./schema.ts";

/** JSON-RPC client for the daemon socket (PLAN §11). Performs the `system.hello` handshake on connect. */

const Envelope = v.union([
  v.object({
    jsonrpc: v.literal("2.0"),
    id: v.union([v.number(), v.string()]),
    result: v.optional(v.unknown()),
    error: v.optional(
      v.object({ code: v.number(), message: v.string(), data: v.optional(v.unknown()) }),
    ),
  }),
  v.object({ jsonrpc: v.literal("2.0"), method: v.string(), params: v.optional(v.unknown()) }),
]);

const HelloSchema = v.object({
  daemonVersion: v.string(),
  protocol: v.number(),
  pid: v.number(),
  capabilities: v.array(v.string()),
  restarting: v.optional(v.boolean()),
});

export interface RpcClient {
  readonly hello: HelloResult;
  call<M extends Method>(
    method: M,
    ...params: Params<M> extends undefined ? [Params<M>?] : [Params<M>]
  ): Promise<Result<M>>;
  /** `handler` receives every notification on this connection; narrow `topic` before reading `params`. */
  subscribe(topics: Topic[], handler: (topic: string, params: unknown) => void): Promise<void>;
  close(): void;
  /** Resolves when the connection closes (daemon exit, network error, or close()). */
  readonly closed: Promise<void>;
}

export class ConnectError extends Error {
  constructor(
    readonly socketPath: string,
    readonly code: string,
  ) {
    super(`can't connect to ${socketPath} (${code})`);
    this.name = "ConnectError";
  }
}

export class ProtocolMismatchError extends Error {
  constructor(readonly hello: HelloResult) {
    super(
      `daemon v${hello.daemonVersion} speaks protocol ${hello.protocol}, this client ${PROTOCOL}; restart this client`,
    );
    this.name = "ProtocolMismatchError";
  }
}

/** The daemon is older than this client and is exiting so a new one can start (PLAN §11 handshake). */
export class DaemonRestartingError extends Error {
  constructor(readonly hello: HelloResult) {
    super(`daemon v${hello.daemonVersion} is restarting for protocol ${PROTOCOL}`);
    this.name = "DaemonRestartingError";
  }
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

export interface ConnectOptions {
  socket: string;
  client: "cli" | "tui" | "ext";
  /** Applied to the connection and the handshake. Default 3000 ms. */
  timeoutMs?: number;
}

export async function connect(opts: ConnectOptions): Promise<RpcClient> {
  const decoder = new LineDecoder();
  const pending = new Map<number | string, Pending>();
  const handlers = new Set<(topic: string, params: unknown) => void>();
  let nextId = 1;
  const { promise: closed, resolve: closedResolve } = Promise.withResolvers<void>();
  let isClosed = false;

  const fail = (e: Error) => {
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };

  const onLine = (line: string) => {
    let msg: v.InferOutput<typeof Envelope>;
    try {
      msg = v.parse(Envelope, JSON.parse(line));
    } catch {
      return; // A malformed line from the daemon is a bug there; dropping it keeps the client alive.
    }
    if ("id" in msg) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result);
    } else {
      for (const h of handlers) h(msg.method, msg.params);
    }
  };

  let socket: Socket<undefined> | undefined;
  let outbox = "";
  const flush = () => {
    if (outbox === "" || !socket) return;
    const written = socket.write(outbox);
    outbox = outbox.slice(written);
  };

  try {
    socket = await Bun.connect({
      unix: opts.socket,
      socket: {
        drain: flush,
        data(_s, data) {
          try {
            for (const line of decoder.push(data)) onLine(line);
          } catch (e) {
            fail(e as Error);
            _s.end();
          }
        },
        close() {
          isClosed = true;
          fail(new Error("daemon connection closed"));
          closedResolve();
        },
        error(_s, e) {
          fail(e);
        },
      },
    });
  } catch (e) {
    const code =
      e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : String(e);
    throw new ConnectError(opts.socket, code);
  }

  const conn = socket;
  const timeoutMs = opts.timeoutMs ?? 3000;

  const rawCall = (method: string, params: unknown, timeout: number | null): Promise<unknown> => {
    if (isClosed) return Promise.reject(new Error("daemon connection closed"));
    const id = nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer =
      timeout === null
        ? undefined
        : setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method} timed out after ${timeout} ms`));
          }, timeout);
    pending.set(id, {
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    outbox += encodeFrame({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    flush();
    return promise;
  };

  let hello: HelloResult;
  try {
    const raw = await rawCall(
      "system.hello",
      { client: opts.client, version: VERSION, protocol: PROTOCOL },
      timeoutMs,
    );
    hello = v.parse(HelloSchema, raw);
  } catch (e) {
    conn.end();
    throw e;
  }
  if (hello.protocol > PROTOCOL) {
    conn.end();
    throw new ProtocolMismatchError(hello);
  }
  if (hello.restarting) {
    conn.end();
    throw new DaemonRestartingError(hello);
  }

  return {
    hello,
    // Long-running methods (library.scan) have no client-side timeout; the daemon answers or the socket closes.
    call: ((method: Method, params?: unknown) =>
      rawCall(method, params, null)) as RpcClient["call"],
    async subscribe(topics, handler) {
      handlers.add(handler);
      await rawCall("events.subscribe", { topics }, timeoutMs);
    },
    close() {
      if (!isClosed) conn.end();
    },
    closed,
  };
}
