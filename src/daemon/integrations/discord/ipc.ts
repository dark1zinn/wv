import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import type { DiscordActivity } from "./activity.ts";

/**
 * Discord's local RPC socket (PLAN §19): `uint32 op` + `uint32 length` (little-endian) + UTF-8 JSON. Only what Rich
 * Presence needs: HANDSHAKE until READY, SET_ACTIVITY, PING/PONG and CLOSE. Works with Vesktop/arRPC too.
 */

export const Op = { handshake: 0, frame: 1, close: 2, ping: 3, pong: 4 } as const;

/** READY carries the user and the client config (a few KB); anything near this is not Discord. */
export const MAX_FRAME = 256 * 1024;
const HEADER = 8;

export interface Frame {
  op: number;
  data: unknown;
}

export class DiscordIpcError extends Error {
  constructor(
    message: string,
    /** Discord's error or close code (4000 = invalid client id, 4006 = invalid argument, …). */
    readonly code?: number,
  ) {
    super(message);
    this.name = "DiscordIpcError";
  }
}

export function encodeFrame(op: number, data: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  const frame = Buffer.allocUnsafe(HEADER + body.length);
  frame.writeUInt32LE(op, 0);
  frame.writeUInt32LE(body.length, 4);
  body.copy(frame, HEADER);
  return frame;
}

/** Cuts a byte stream into frames: chunks may hold part of a frame or several. */
export class FrameReader {
  #buf: Buffer | null = null;

  constructor(readonly max = MAX_FRAME) {}

  /** Throws DiscordIpcError on an oversized frame or a body that isn't JSON; the stream is unusable after that. */
  push(chunk: Buffer): Frame[] {
    let buf = this.#buf ? Buffer.concat([this.#buf, chunk]) : chunk;
    const frames: Frame[] = [];
    while (buf.length >= HEADER) {
      const op = buf.readUInt32LE(0);
      const len = buf.readUInt32LE(4);
      if (len > this.max) throw new DiscordIpcError(`frame of ${len} bytes exceeds ${this.max}`);
      if (buf.length < HEADER + len) break;
      let data: unknown;
      try {
        data = JSON.parse(buf.toString("utf8", HEADER, HEADER + len));
      } catch {
        throw new DiscordIpcError("frame body is not JSON");
      }
      frames.push({ op, data });
      buf = buf.subarray(HEADER + len);
    }
    this.#buf = buf.length > 0 ? buf : null;
    return frames;
  }
}

/** Directories Discord puts its socket in, most likely first; env is injected so tests never see a real one. */
export function socketDirs(env: Record<string, string | undefined>): string[] {
  const xdg = env.XDG_RUNTIME_DIR;
  const dirs = [
    xdg,
    xdg && join(xdg, "app", "com.discordapp.Discord"),
    xdg && join(xdg, "snap.discord"),
    env.TMPDIR,
    env.TMP,
    env.TEMP,
    "/tmp",
  ];
  return [
    ...new Set(dirs.filter((d): d is string => !!d).map((d) => d.replace(/\/+$/, "") || "/")),
  ];
}

const SOCKET_RE = /^discord-ipc-\d$/;

/**
 * The `discord-ipc-{0..9}` sockets present now, in connect order, each with its inode: a restarted Discord makes a new
 * socket at the same path, which is how a stale file is told apart from a fresh one. Cheap: one readdir per dir.
 */
export function findSockets(dirs: string[]): { path: string; ino: number }[] {
  const found: { path: string; ino: number }[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.filter((n) => SOCKET_RE.test(n)).sort()) {
      const path = join(dir, name);
      try {
        const st = statSync(path);
        if (st.isSocket()) found.push({ path, ino: st.ino });
      } catch {
        // Gone between readdir and stat.
      }
    }
  }
  return found;
}

export interface DiscordIpcOptions {
  path: string;
  clientId: string;
  /** For the handshake and each reply. */
  timeoutMs?: number;
  /** A READY connection ended (Discord quit, CLOSE, a broken frame, a reply timeout, or `close()`). Called once. */
  onClose?: (reason: string) => void;
}

interface Pending {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: Timer;
}

const DEFAULT_TIMEOUT_MS = 5000;

/** One connection, READY on return. */
export class DiscordIpc {
  readonly #socket: Socket;
  readonly #o: DiscordIpcOptions;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, Pending>();
  #closed = false;
  /** `close()` ends the socket gracefully so the CLOSE frame goes out first. */
  #closing = false;
  #ready = false;
  /** Settles the handshake. */
  #onEnd: ((reason: string) => void) | null = null;

  private constructor(socket: Socket, o: DiscordIpcOptions) {
    this.#socket = socket;
    this.#o = o;
    this.#timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  static connect(o: DiscordIpcOptions): Promise<DiscordIpc> {
    const { promise, resolve, reject } = Promise.withResolvers<DiscordIpc>();
    const socket = createConnection({ path: o.path });
    const ipc = new DiscordIpc(socket, o);
    const reader = new FrameReader();
    const timer = setTimeout(() => ipc.#end("no READY from Discord"), ipc.#timeoutMs);
    // Before READY every ending is a failed handshake; the first reason given wins.
    let reason: Error | null = null;
    ipc.#onEnd = (why) => {
      clearTimeout(timer);
      if (!ipc.#ready) reject(reason ?? new DiscordIpcError(why));
    };
    socket.on("connect", () =>
      socket.write(encodeFrame(Op.handshake, { v: 1, client_id: o.clientId })),
    );
    socket.on("error", (e) => {
      reason ??= e;
      ipc.#end(e.message);
    });
    socket.on("close", () => ipc.#end("closed by Discord"));
    socket.on("data", (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = reader.push(chunk);
      } catch (e) {
        reason ??= e as Error;
        ipc.#end((e as Error).message);
        return;
      }
      for (const f of frames) {
        if (ipc.#ready) {
          ipc.#frame(f);
          continue;
        }
        const msg = asRecord(f.data);
        if (f.op === Op.frame && msg.evt === "READY") {
          clearTimeout(timer);
          ipc.#ready = true;
          resolve(ipc);
        } else if (f.op === Op.close || (f.op === Op.frame && msg.evt === "ERROR")) {
          const err = asRecord(f.op === Op.close ? msg : msg.data);
          reason ??= new DiscordIpcError(errorMessage(err), errorCode(err));
          ipc.#end(reason.message);
          return;
        } else if (f.op === Op.ping) {
          socket.write(encodeFrame(Op.pong, f.data));
        }
      }
    });
    return promise;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** null clears it. Rejects with Discord's ERROR reply; a reply that never comes ends the connection. */
  setActivity(activity: DiscordActivity | null, pid: number = process.pid): Promise<void> {
    if (this.#closed) return Promise.reject(new DiscordIpcError("not connected"));
    const nonce = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      this.#pending.delete(nonce);
      reject(new DiscordIpcError("Discord didn't answer SET_ACTIVITY"));
      this.#end("reply timeout");
    }, this.#timeoutMs);
    this.#pending.set(nonce, { resolve, reject, timer });
    this.#socket.write(
      encodeFrame(Op.frame, { cmd: "SET_ACTIVITY", args: { pid, activity }, nonce }),
    );
    return promise;
  }

  /** Sends CLOSE and waits (bounded) for the socket to go. Idempotent. */
  async close(timeoutMs = 500): Promise<void> {
    if (this.#closed) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, timeoutMs);
    this.#socket.once("close", () => resolve());
    this.#closing = true;
    this.#socket.end(encodeFrame(Op.close, {}));
    this.#end("closed");
    await promise;
    clearTimeout(timer);
    this.#socket.destroy();
  }

  #frame(f: Frame): void {
    if (f.op === Op.ping) {
      this.#socket.write(encodeFrame(Op.pong, f.data));
      return;
    }
    if (f.op === Op.close) {
      this.#socket.destroy();
      this.#end("CLOSE from Discord");
      return;
    }
    if (f.op !== Op.frame) return;
    const msg = asRecord(f.data);
    const nonce = typeof msg.nonce === "string" ? msg.nonce : null;
    const p = nonce === null ? undefined : this.#pending.get(nonce);
    if (!p || nonce === null) return;
    this.#pending.delete(nonce);
    clearTimeout(p.timer);
    if (msg.evt === "ERROR") {
      const err = asRecord(msg.data);
      p.reject(new DiscordIpcError(errorMessage(err), errorCode(err)));
    } else p.resolve();
  }

  #end(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DiscordIpcError(`connection ended: ${reason}`));
    }
    this.#pending.clear();
    if (!this.#closing) this.#socket.destroy();
    this.#onEnd?.(reason);
    if (this.#ready) this.#o.onClose?.(reason);
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function errorMessage(e: Record<string, unknown>): string {
  return typeof e.message === "string" && e.message ? e.message : "Discord refused";
}

function errorCode(e: Record<string, unknown>): number | undefined {
  return typeof e.code === "number" ? e.code : undefined;
}
