import type { Socket, UnixSocketListener } from "bun";
import { chmodSync, unlinkSync } from "node:fs";
import * as v from "valibot";
import type { Logger } from "../core/log.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import { encodeFrame, FrameTooLargeError, LineDecoder, Outbox } from "../ipc/framing.ts";
import type { Notifications, Result } from "../ipc/protocol.ts";
import { peerUidReader } from "./peer.ts";
import {
  isMethod,
  type Method,
  ParamSchemas,
  type ParsedParams,
  type Topic,
} from "../ipc/schema.ts";

/** JSON-RPC 2.0 over NDJSON on a unix socket (PLAN §11). */

export interface Connection {
  readonly id: number;
  client: "cli" | "tui" | "ext" | null;
  readonly topics: Set<Topic>;
  /** Close after flushing (used when the daemon is about to exit). */
  end(): void;
}

export type Handler<M extends Method> = (
  params: ParsedParams<M>,
  conn: Connection,
) => Promise<Result<M>> | Result<M>;
export type Handlers = { [M in Method]: Handler<M> };

interface ConnState extends Connection {
  decoder: LineDecoder;
  outbox: Outbox;
  socket: Socket<ConnState>;
}

const Request = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(v.union([v.number(), v.string()])),
  method: v.string(),
  params: v.optional(v.unknown()),
});

export class RpcServer {
  #listener: UnixSocketListener<ConnState> | null = null;
  #conns = new Set<ConnState>();
  #nextId = 1;
  readonly #peerUid = peerUidReader();

  constructor(
    readonly socketPath: string,
    readonly handlers: Handlers,
    readonly log: Logger,
    /** The only user who may connect; undefined where the system has no user ids. */
    readonly uid: number | undefined = process.getuid?.(),
  ) {}

  /** Whether another user is connecting. The socket's mode already keeps others out; this holds if that is loosened. */
  #isStranger(socket: Socket<ConnState>): boolean {
    // `fd` is missing from Bun's types.
    const { fd } = socket as unknown as { fd: number };
    const uid = this.#peerUid?.(fd) ?? null;
    if (uid === null || this.uid === undefined || uid === this.uid) return false;
    this.log.warn("refused a connection from another user", { uid });
    return true;
  }

  listen() {
    // Bind with a private umask so the socket is never briefly world-accessible, then make 0600 explicit.
    const umask = process.umask(0o077);
    try {
      this.#listener = Bun.listen<ConnState>({
        unix: this.socketPath,
        socket: {
          open: (socket) => {
            if (this.#isStranger(socket)) {
              socket.terminate();
              return;
            }
            const conn: ConnState = {
              id: this.#nextId++,
              client: null,
              topics: new Set(),
              decoder: new LineDecoder(),
              outbox: new Outbox(),
              socket,
              end: () => socket.end(),
            };
            socket.data = conn;
            this.#conns.add(conn);
          },
          data: (socket, data) => {
            const conn = socket.data;
            let lines: string[];
            try {
              lines = conn.decoder.push(data);
            } catch (e) {
              const code =
                e instanceof FrameTooLargeError ? RpcCode.INVALID_REQUEST : RpcCode.PARSE_ERROR;
              this.#send(conn, {
                jsonrpc: "2.0",
                id: null,
                error: { code, message: (e as Error).message },
              });
              socket.end();
              return;
            }
            for (const line of lines) void this.#handle(conn, line);
          },
          drain: (socket) => this.#flush(socket.data),
          close: (socket) => {
            this.#conns.delete(socket.data);
          },
          error: (socket, e) => {
            this.log.debug("client socket error", { conn: socket.data?.id, error: e.message });
          },
        },
      });
    } finally {
      process.umask(umask);
    }
    chmodSync(this.socketPath, 0o600);
  }

  #flush(conn: ConnState) {
    conn.outbox.flush(conn.socket);
  }

  #send(conn: ConnState, msg: unknown) {
    conn.outbox.push(encodeFrame(msg));
    this.#flush(conn);
  }

  async #handle(conn: ConnState, line: string) {
    let id: number | string | null = null;
    let called: Method | null = null;
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new RpcError(RpcCode.PARSE_ERROR, "invalid JSON");
      }
      const req = v.safeParse(Request, raw);
      if (!req.success) throw new RpcError(RpcCode.INVALID_REQUEST, "not a JSON-RPC 2.0 request");
      id = req.output.id ?? null;
      const { method } = req.output;
      if (!isMethod(method))
        throw new RpcError(RpcCode.METHOD_NOT_FOUND, `unknown method ${method}`);
      if (conn.client === null && method !== "system.hello") {
        throw new RpcError(RpcCode.INVALID_REQUEST, "call system.hello first");
      }
      called = method;
      const parsed = v.safeParse(ParamSchemas[method], req.output.params);
      if (!parsed.success) {
        throw new RpcError(
          RpcCode.INVALID_PARAMS,
          parsed.issues.map((i) => `${v.getDotPath(i) ?? "params"}: ${i.message}`).join("; "),
        );
      }
      // The map is keyed by method, so the handler matches its params; TS can't correlate the union itself.
      const handler = this.handlers[method] as Handler<Method>;
      const result = await handler(parsed.output as ParsedParams<Method>, conn);
      // The handshake is the server's business; handlers only describe the daemon.
      if (method === "system.hello")
        conn.client = (parsed.output as ParsedParams<"system.hello">).client;
      if (id !== null) this.#send(conn, { jsonrpc: "2.0", id, result });
    } catch (e) {
      if (!(e instanceof RpcError))
        // Never the parameters: a login or a token may be in them.
        this.log.error("handler failed", { method: called, error: e });
      const err =
        e instanceof RpcError
          ? e.toJSON()
          : { code: RpcCode.INTERNAL, message: (e as Error).message };
      // Notifications get no reply (JSON-RPC 2.0 §4.1); unparseable requests get one with a null id (§5).
      const unparseable = err.code === RpcCode.PARSE_ERROR || err.code === RpcCode.INVALID_REQUEST;
      if (id !== null || unparseable) this.#send(conn, { jsonrpc: "2.0", id, error: err });
    }
  }

  broadcast<T extends keyof Notifications>(topic: T, params: Notifications[T]) {
    let frame: string | null = null;
    for (const conn of this.#conns) {
      if (!conn.topics.has(topic)) continue;
      frame ??= encodeFrame({ jsonrpc: "2.0", method: topic, params });
      conn.outbox.push(frame);
      this.#flush(conn);
    }
  }

  /** Whether any client listens to `topic` (work only worth doing for an audience). */
  hasSubscriber(topic: Topic): boolean {
    for (const c of this.#conns) if (c.topics.has(topic)) return true;
    return false;
  }

  get connections(): number {
    return this.#conns.size;
  }

  close() {
    for (const c of this.#conns) c.socket.end();
    this.#listener?.stop(true);
    this.#listener = null;
    try {
      unlinkSync(this.socketPath);
    } catch {
      // Already gone.
    }
  }
}
