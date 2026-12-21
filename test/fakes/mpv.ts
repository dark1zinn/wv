import type { Socket, UnixSocketListener } from "bun";
import type { MpvProcess } from "../../src/daemon/engine/mpv.ts";

/** Returned by a `reply` override to leave a command unanswered. */
export const NO_REPLY = Symbol("no-reply");

export type FakeCommand = unknown[] | { name: string; [arg: string]: unknown };

interface FakeEntry {
  id: number;
  filename: string;
}

export function commandName(cmd: FakeCommand): string {
  return Array.isArray(cmd) ? String(cmd[0]) : cmd.name;
}

/**
 * Scriptable fake mpv: `spawn` is the engine's spawn seam. Each spawn starts a JSON IPC server on the
 * `--input-ipc-server` socket that records commands, answers with `request_id`, and keeps a tiny playlist.
 */
export class FakeMpv {
  readonly spawns: string[][] = [];
  /** Every command received, across all spawned instances. */
  readonly commands: FakeCommand[] = [];
  /** Override a reply: return the `data`, throw to reply with an error, or return NO_REPLY. */
  reply: ((cmd: FakeCommand) => unknown) | null = null;
  playlist: FakeEntry[] = [];

  private server: UnixSocketListener<undefined> | null = null;
  private readonly sockets = new Set<Socket<undefined>>();
  private resolveExit: ((code: number) => void) | null = null;
  private observed: Record<string, number> = {};
  private nextEntryId = 1;
  private inbox = "";

  readonly spawn = (argv: string[]): MpvProcess => {
    this.spawns.push(argv);
    const sock = argv.find((a) => a.startsWith("--input-ipc-server="))?.slice(19);
    if (!sock) throw new Error("fake mpv: no --input-ipc-server");
    this.observed = {};
    this.playlist = [];
    this.server = Bun.listen<undefined>({
      unix: sock,
      socket: {
        open: (s) => {
          this.sockets.add(s);
        },
        data: (s, chunk) => this.onData(s, chunk),
        close: (s) => {
          this.sockets.delete(s);
        },
      },
    });
    const { promise, resolve } = Promise.withResolvers<number>();
    this.resolveExit = resolve;
    return {
      exited: promise,
      kill: (signal) => this.exit(signal === 9 ? 137 : 0),
      pid: 4000 + this.spawns.length,
    };
  };

  get alive(): boolean {
    return this.server !== null;
  }

  /** Simulate mpv dying: drop the socket and resolve `exited`. */
  crash(code = 139): void {
    this.exit(code);
  }

  emit(event: Record<string, unknown>): void {
    const line = `${JSON.stringify(event)}\n`;
    for (const s of this.sockets) s.write(line);
  }

  setProperty(name: string, data: unknown): void {
    const id = this.observed[name];
    if (id === undefined) throw new Error(`fake mpv: ${name} is not observed`);
    this.emit(
      data === undefined
        ? { event: "property-change", id, name }
        : { event: "property-change", id, name, data },
    );
  }

  /** `start-file` + `file-loaded` for a playlist entry. */
  startFile(id: number): void {
    this.emit({ event: "start-file", playlist_entry_id: id });
    this.emit({ event: "file-loaded" });
  }

  endFile(id: number, reason: string, fileError?: string): void {
    this.emit({ event: "end-file", reason, playlist_entry_id: id, file_error: fileError });
  }

  /** Commands named `name`, in arrival order. */
  named(name: string): FakeCommand[] {
    return this.commands.filter((c) => commandName(c) === name);
  }

  /** Resolve once `pred` holds (polls every 5 ms). */
  async until(pred: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!pred()) {
      if (performance.now() > deadline) throw new Error("fake mpv: condition not met in time");
      await Bun.sleep(5);
    }
  }

  private exit(code: number): void {
    if (!this.server) return;
    for (const s of this.sockets) s.end();
    this.sockets.clear();
    this.server.stop(true);
    this.server = null;
    this.inbox = "";
    this.resolveExit?.(code);
    this.resolveExit = null;
  }

  private onData(s: Socket<undefined>, chunk: Uint8Array): void {
    this.inbox += new TextDecoder().decode(chunk);
    let nl = this.inbox.indexOf("\n");
    while (nl >= 0) {
      const line = this.inbox.slice(0, nl);
      this.inbox = this.inbox.slice(nl + 1);
      const msg: { command: FakeCommand; request_id: number } = JSON.parse(line);
      this.onCommand(s, msg.command, msg.request_id);
      nl = this.inbox.indexOf("\n");
    }
  }

  private onCommand(s: Socket<undefined>, cmd: FakeCommand, requestId: number): void {
    this.commands.push(cmd);
    let data: unknown;
    let error = "success";
    try {
      data = this.reply ? this.reply(cmd) : this.defaultReply(cmd);
      if (data === undefined) data = this.defaultReply(cmd);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      data = null;
    }
    if (data === NO_REPLY) return;
    s.write(`${JSON.stringify({ request_id: requestId, error, data })}\n`);
    if (commandName(cmd) === "quit") queueMicrotask(() => this.exit(0));
  }

  private defaultReply(cmd: FakeCommand): unknown {
    const name = commandName(cmd);
    if (Array.isArray(cmd)) {
      if (name === "observe_property") this.observed[String(cmd[2])] = Number(cmd[1]);
      if (name === "get_property" && cmd[1] === "playlist") return this.playlist;
      if (name === "playlist-remove") this.playlist.splice(Number(cmd[1]), 1);
      if (name === "playlist-clear") this.playlist = this.playlist.slice(-1);
      if (name === "stop") this.playlist = [];
      return null;
    }
    if (name === "loadfile") {
      const entry = { id: this.nextEntryId++, filename: String(cmd.url) };
      this.playlist = cmd.flags === "replace" ? [entry] : [...this.playlist, entry];
      return { playlist_entry_id: entry.id };
    }
    return null;
  }
}
