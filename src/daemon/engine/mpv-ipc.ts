import type { Socket } from "bun";
import * as v from "valibot";

/** Minimal mpv JSON IPC client (newline-delimited JSON over a unix socket, `request_id` correlation). */

const ReplySchema = v.object({
  request_id: v.number(),
  error: v.string(),
  data: v.optional(v.unknown()),
});
const EventSchema = v.looseObject({ event: v.string() });

export type MpvEventMessage = v.InferOutput<typeof EventSchema>;
/** Positional (`["seek", 1, "absolute"]`) or named (`{ name: "loadfile", … }`) command. */
export type MpvCommand = unknown[] | { name: string; [arg: string]: unknown };

interface Pending {
  name: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

export interface MpvIpcHandlers {
  onEvent(msg: MpvEventMessage): void;
  /** Called once when the connection is gone (peer closed, error, or `close()`). */
  onClose(): void;
}

const encoder = new TextEncoder();

export class MpvIpcClient {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private socket: Socket<undefined> | null = null;
  private outbox: Uint8Array | null = null;
  private inbox = "";
  private readonly decoder = new TextDecoder();
  private closed = false;

  private constructor(private readonly handlers: MpvIpcHandlers) {}

  /** Connect once; rejects if nothing accepts on `path`. */
  static async connect(path: string, handlers: MpvIpcHandlers): Promise<MpvIpcClient> {
    const client = new MpvIpcClient(handlers);
    client.socket = await Bun.connect<undefined>({
      unix: path,
      socket: {
        data: (_s, chunk) => client.onData(chunk),
        drain: () => client.flush(),
        close: () => client.close(),
        error: () => client.close(),
      },
    });
    return client;
  }

  /** Poll `path` every `stepMs` until mpv accepts or `timeoutMs` passes / `abort()` turns true. */
  static async connectWithRetry(
    path: string,
    handlers: MpvIpcHandlers,
    opts: { timeoutMs: number; stepMs: number; abort: () => boolean },
  ): Promise<MpvIpcClient> {
    const deadline = performance.now() + opts.timeoutMs;
    for (;;) {
      try {
        return await MpvIpcClient.connect(path, handlers);
      } catch (err) {
        if (opts.abort())
          throw new Error("mpv exited before its IPC socket came up", { cause: err });
        if (performance.now() >= deadline) {
          throw new Error(`mpv IPC socket ${path} did not come up: ${String(err)}`, { cause: err });
        }
        await Bun.sleep(opts.stepMs);
      }
    }
  }

  /** Send a command; resolves with the reply's `data`, rejects on an mpv error or disconnect. */
  command(cmd: MpvCommand): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("mpv IPC disconnected"));
    const id = this.nextId++;
    const name = Array.isArray(cmd) ? String(cmd[0]) : cmd.name;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { name, resolve, reject });
    this.write(`${JSON.stringify({ command: cmd, request_id: id })}\n`);
    return promise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket?.end();
    this.socket = null;
    this.outbox = null;
    const err = new Error("mpv IPC disconnected");
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.handlers.onClose();
  }

  private write(line: string): void {
    const bytes = encoder.encode(line);
    if (this.outbox) {
      const merged = new Uint8Array(this.outbox.length + bytes.length);
      merged.set(this.outbox);
      merged.set(bytes, this.outbox.length);
      this.outbox = merged;
      return;
    }
    this.outbox = bytes;
    this.flush();
  }

  private flush(): void {
    if (!this.socket || !this.outbox) return;
    const written = this.socket.write(this.outbox);
    this.outbox = written >= this.outbox.length ? null : this.outbox.subarray(Math.max(0, written));
  }

  private onData(chunk: Uint8Array): void {
    this.inbox += this.decoder.decode(chunk, { stream: true });
    let nl = this.inbox.indexOf("\n");
    while (nl >= 0) {
      const line = this.inbox.slice(0, nl);
      this.inbox = this.inbox.slice(nl + 1);
      if (line.trim()) this.onLine(line);
      if (this.closed) return;
      nl = this.inbox.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const event = v.safeParse(EventSchema, msg);
    if (event.success) {
      this.handlers.onEvent(event.output);
      return;
    }
    const reply = v.safeParse(ReplySchema, msg);
    if (!reply.success) return;
    const p = this.pending.get(reply.output.request_id);
    if (!p) return;
    this.pending.delete(reply.output.request_id);
    if (reply.output.error === "success") p.resolve(reply.output.data ?? null);
    else p.reject(new Error(`mpv ${p.name}: ${reply.output.error}`));
  }
}
