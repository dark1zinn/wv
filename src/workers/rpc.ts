import type { LogFields, Logger, LogLevel } from "../core/log.ts";

/**
 * Typed worker RPC (PLAN §12). Requests `{ id, method, params }` → replies `{ id, result }` or `{ id, error: { message } }`;
 * the worker may also push `{ event, data }` at any time.
 *
 * `Api` maps method names to `{ params; result }`; `Events` maps event names to their payloads.
 */

export type ApiOf<Api> = { [M in keyof Api]: { params: unknown; result: unknown } };
export type EventMessage<Events> = {
  [K in keyof Events]: { event: K; data: Events[K] };
}[keyof Events];

/** The part of `Worker` / `MessagePort` / worker `self` the RPC needs. */
export interface RpcPort {
  postMessage(message: unknown, transfer: Bun.Transferable[]): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
}

export interface WorkerClient<Api extends ApiOf<Api>, Events> {
  call<M extends keyof Api & string>(
    method: M,
    params: Api[M]["params"],
    opts?: { transfer?: Bun.Transferable[] },
  ): Promise<Api[M]["result"]>;
  /** Returns an unsubscribe function. */
  onEvent(cb: (e: EventMessage<Events>) => void): () => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

export function createWorkerClient<Api extends ApiOf<Api>, Events = Record<never, never>>(
  worker: RpcPort,
): WorkerClient<Api, Events> {
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const listeners = new Set<(e: EventMessage<Events>) => void>();
  let dead: Error | null = null;

  const fail = (err: Error) => {
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  worker.addEventListener("message", (e) => {
    const msg: unknown = e instanceof MessageEvent ? e.data : undefined;
    if (typeof msg !== "object" || msg === null) return;
    if ("id" in msg && typeof msg.id === "number") {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if ("error" in msg) {
        p.reject(toWorkerError(msg.error));
      } else {
        p.resolve("result" in msg ? msg.result : undefined);
      }
      return;
    }
    if ("event" in msg && typeof msg.event === "string") {
      // The worker is our own code; its event payloads are typed by `Events`.
      const ev = msg as EventMessage<Events>;
      for (const cb of listeners) cb(ev);
    }
  });
  worker.addEventListener("error", (e) => {
    fail(new Error(e instanceof ErrorEvent ? e.message || "worker crashed" : "worker crashed"));
  });
  worker.addEventListener("close", () => fail(new Error("worker exited")));
  if ("start" in worker && typeof worker.start === "function") worker.start();

  return {
    call(method, params, opts) {
      if (dead) return Promise.reject(dead);
      const id = nextId++;
      // Resolved with the handler's return value for `method`, which `Api` types.
      const { promise, resolve, reject } = Promise.withResolvers<Api[typeof method]["result"]>();
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ id, method, params }, opts?.transfer ?? []);
      return promise;
    },
    onEvent(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

/** An error thrown by a worker handler; `kind`/`retryAfterMs` survive the thread boundary. */
export class WorkerError extends Error {
  constructor(
    message: string,
    readonly kind?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "WorkerError";
  }
}

function toWorkerError(err: unknown): WorkerError {
  if (typeof err !== "object" || err === null) return new WorkerError("worker error");
  const e = err as { message?: unknown; kind?: unknown; retryAfterMs?: unknown };
  return new WorkerError(
    typeof e.message === "string" ? e.message : "worker error",
    typeof e.kind === "string" ? e.kind : undefined,
    typeof e.retryAfterMs === "number" ? e.retryAfterMs : undefined,
  );
}

function serializeError(err: unknown): { message: string; kind?: string; retryAfterMs?: number } {
  if (!(err instanceof Error)) return { message: String(err) };
  const e = err as Error & { kind?: unknown; retryAfterMs?: unknown };
  return {
    message: e.message,
    ...(typeof e.kind === "string" ? { kind: e.kind } : {}),
    ...(typeof e.retryAfterMs === "number" ? { retryAfterMs: e.retryAfterMs } : {}),
  };
}

/** Event that forwards a worker's log lines to the daemon logger. */
export type LogEvent = { log: { level: LogLevel; msg: string; fields: LogFields } };

/** A Logger inside a worker that emits `log` events. */
export function workerLogger<E extends LogEvent>(emit: Emit<E>, bindings: LogFields): Logger {
  const at =
    (level: LogLevel) =>
    (msg: string, fields: LogFields = {}) =>
      emit("log", { level, msg, fields: { ...bindings, ...fields } });
  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: (more) => workerLogger(emit, { ...bindings, ...more }),
  };
}

export type Emit<Events> = <K extends keyof Events & string>(
  event: K,
  data: Events[K],
  transfer?: Bun.Transferable[],
) => void;

type Reply<R> = R | Transfer<R>;

export type Handlers<Api extends ApiOf<Api>, Events> = {
  [M in keyof Api]: (
    params: Api[M]["params"],
    emit: Emit<Events>,
  ) => Reply<Api[M]["result"]> | Promise<Reply<Api[M]["result"]>>;
};

/** A handler result that should transfer buffers instead of cloning them. */
export class Transfer<T> {
  constructor(
    readonly value: T,
    readonly transfer: Bun.Transferable[],
  ) {}
}

/**
 * Worker side: dispatch requests to `handlers`; thrown errors and rejections reach the caller as rejected promises.
 * `port` defaults to the worker global scope. Returns the `emit` function handed to handlers.
 */
export function serveWorker<Api extends ApiOf<Api>, Events = Record<never, never>>(
  handlers: Handlers<Api, Events>,
  port: RpcPort = globalThis,
): Emit<Events> {
  const emit: Emit<Events> = (event, data, transfer) =>
    port.postMessage({ event, data }, transfer ?? []);
  port.addEventListener("message", async (e) => {
    const msg: unknown = e instanceof MessageEvent ? e.data : undefined;
    if (typeof msg !== "object" || msg === null || !("id" in msg) || !("method" in msg)) return;
    const { id, method } = msg;
    try {
      if (typeof method !== "string" || !Object.hasOwn(handlers, method))
        throw new Error(`unknown method ${String(method)}`);
      const handler = handlers[method as keyof Api];
      const result: unknown = await handler("params" in msg ? msg.params : undefined, emit);
      if (result instanceof Transfer)
        port.postMessage({ id, result: result.value }, result.transfer);
      else port.postMessage({ id, result }, []);
    } catch (err) {
      port.postMessage({ id, error: serializeError(err) }, []);
    }
  });
  if ("start" in port && typeof port.start === "function") port.start();
  return emit;
}
