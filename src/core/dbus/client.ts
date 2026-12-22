import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import {
  type DBusValue,
  decodeMessage,
  encodeMessage,
  frameLength,
  type Message,
  MessageFlag,
  MessageType,
  Variant,
} from "./wire.ts";

/**
 * A minimal D-Bus client over a Unix socket: SASL EXTERNAL, Hello, method calls, signals, and exported objects with
 * the standard Introspectable, Peer and Properties interfaces. Enough for MPRIS; no fd passing, no TCP.
 */

export const DBusErrors = {
  Failed: "org.freedesktop.DBus.Error.Failed",
  UnknownMethod: "org.freedesktop.DBus.Error.UnknownMethod",
  UnknownInterface: "org.freedesktop.DBus.Error.UnknownInterface",
  UnknownObject: "org.freedesktop.DBus.Error.UnknownObject",
  UnknownProperty: "org.freedesktop.DBus.Error.UnknownProperty",
  PropertyReadOnly: "org.freedesktop.DBus.Error.PropertyReadOnly",
  InvalidArgs: "org.freedesktop.DBus.Error.InvalidArgs",
  NotSupported: "org.freedesktop.DBus.Error.NotSupported",
  Disconnected: "org.freedesktop.DBus.Error.Disconnected",
  NoReply: "org.freedesktop.DBus.Error.NoReply",
} as const;

/** An error reply, ours or the peer's. */
export class DBusError extends Error {
  override name = "DBusError";
  constructor(
    readonly errorName: string,
    message: string = errorName,
  ) {
    super(message);
  }
}

export interface BusAddress {
  transport: string;
  params: Record<string, string>;
}

/** Parse a server address list (`unix:path=/run/user/1000/bus;unix:abstract=/tmp/x,guid=…`), values unescaped. */
export function parseAddress(address: string): BusAddress[] {
  const out: BusAddress[] = [];
  for (const entry of address.split(";")) {
    if (entry === "") continue;
    const colon = entry.indexOf(":");
    if (colon <= 0) throw new Error(`invalid D-Bus address "${entry}"`);
    const params: Record<string, string> = {};
    const rest = entry.slice(colon + 1);
    for (const kv of rest === "" ? [] : rest.split(",")) {
      const eq = kv.indexOf("=");
      if (eq <= 0) throw new Error(`invalid D-Bus address "${entry}"`);
      const key = kv.slice(0, eq);
      if (key in params) throw new Error(`duplicate key "${key}" in D-Bus address`);
      try {
        params[key] = decodeURIComponent(kv.slice(eq + 1));
      } catch {
        throw new Error(`invalid escape in D-Bus address "${entry}"`);
      }
    }
    out.push({ transport: entry.slice(0, colon), params });
  }
  return out;
}

/** The socket path to connect to; abstract names get their leading NUL. Null for transports we cannot use. */
function socketPath(a: BusAddress): string | null {
  if (a.transport !== "unix") return null;
  if (a.params.path !== undefined) return a.params.path;
  if (a.params.abstract !== undefined) return `\0${a.params.abstract}`;
  return null;
}

export interface MethodDef {
  /** Argument names to types, in order. */
  in?: Record<string, string>;
  out?: Record<string, string>;
  call(args: DBusValue[], m: Message): DBusValue[] | void | Promise<DBusValue[] | void>;
}

export interface PropertyDef {
  type: string;
  get(): DBusValue;
  /** Present: the property is writable. `value` already has `type`. */
  set?(value: DBusValue): void | Promise<void>;
  /** False when changes are not announced in PropertiesChanged (read it instead). */
  emitsChange?: false;
}

export interface DBusInterface {
  name: string;
  methods?: Record<string, MethodDef>;
  properties?: Record<string, PropertyDef>;
  /** Signal names to their argument names and types. */
  signals?: Record<string, Record<string, string>>;
}

export interface CallRequest {
  destination?: string;
  path: string;
  interface?: string;
  member: string;
  signature?: string;
  body?: DBusValue[];
  timeoutMs?: number;
}

export interface ConnectOptions {
  /** For connecting, authenticating and Hello together. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Refuse a server whose guid differs from the address's (default true). Off for reconnecting to a session bus that
   * restarted: same socket, new guid, while the environment still holds the old one.
   */
  checkGuid?: boolean;
}

const BUS = "org.freedesktop.DBus";
const PROPS = "org.freedesktop.DBus.Properties";
const INTROSPECTABLE = "org.freedesktop.DBus.Introspectable";
const PEER = "org.freedesktop.DBus.Peer";
const CALL_TIMEOUT_MS = 25_000;

const STANDARD_XML = `  <interface name="${PEER}">
    <method name="Ping"/>
    <method name="GetMachineId"><arg name="machine_uuid" type="s" direction="out"/></method>
  </interface>
  <interface name="${INTROSPECTABLE}">
    <method name="Introspect"><arg name="xml_data" type="s" direction="out"/></method>
  </interface>
  <interface name="${PROPS}">
    <method name="Get"><arg name="interface_name" type="s" direction="in"/><arg name="property_name" type="s" direction="in"/><arg name="value" type="v" direction="out"/></method>
    <method name="GetAll"><arg name="interface_name" type="s" direction="in"/><arg name="props" type="a{sv}" direction="out"/></method>
    <method name="Set"><arg name="interface_name" type="s" direction="in"/><arg name="property_name" type="s" direction="in"/><arg name="value" type="v" direction="in"/></method>
    <signal name="PropertiesChanged"><arg name="interface_name" type="s"/><arg name="changed_properties" type="a{sv}"/><arg name="invalidated_properties" type="as"/></signal>
  </interface>
`;

let machineId: string | null | undefined;

function readMachineId(): string | null {
  if (machineId !== undefined) return machineId;
  machineId = null;
  for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      machineId = readFileSync(f, "utf8").trim();
      break;
    } catch {
      // Not there: try the next location.
    }
  }
  return machineId;
}

const xmlEscape = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

interface Pending {
  resolve: (body: DBusValue[]) => void;
  reject: (e: Error) => void;
  timer: Timer;
}

export class DBusConnection {
  readonly #socket: Socket;
  #buf: Uint8Array = new Uint8Array(0);
  #authed = false;
  #onAuth: ((err: Error | null) => void) | null = null;
  #serial = 0;
  #uniqueName = "";
  /** The server's guid from authentication. */
  #guid = "";
  readonly #pending = new Map<number, Pending>();
  readonly #objects = new Map<string, Map<string, DBusInterface>>();
  readonly #signalListeners = new Set<(m: Message) => void>();
  readonly #closeListeners = new Set<(err: Error | null) => void>();
  #closed: Promise<void> | null = null;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Uint8Array) => this.#onData(chunk));
    socket.on("error", (e) => this.#teardown(e));
    socket.on("close", () => this.#teardown(null));
  }

  /** Connect to the first usable entry of `address`, authenticate and say Hello. */
  static async connect(address: string, opts: ConnectOptions = {}): Promise<DBusConnection> {
    const entries = parseAddress(address);
    let lastError: Error = new Error(`no usable D-Bus transport in "${address}"`);
    for (const a of entries) {
      const path = socketPath(a);
      if (path === null) continue;
      try {
        const guid = opts.checkGuid === false ? null : (a.params.guid ?? null);
        return await DBusConnection.#open(path, guid, opts);
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        lastError = e as Error;
      }
    }
    throw lastError;
  }

  static async #open(
    path: string,
    guid: string | null,
    opts: ConnectOptions,
  ): Promise<DBusConnection> {
    const socket = createConnection({ path });
    const conn = new DBusConnection(socket);
    const fail = (e: Error) => conn.#teardown(e);
    const timer = setTimeout(
      () => fail(new Error("timed out connecting to D-Bus")),
      opts.timeoutMs ?? 5000,
    );
    const onAbort = () => fail(new Error("aborted"));
    opts.signal?.addEventListener("abort", onAbort);
    try {
      if (opts.signal?.aborted) throw new Error("aborted");
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const off = conn.onClose((e) => reject(e ?? new Error("D-Bus connection closed")));
      conn.#onAuth = (err) => (err ? reject(err) : resolve());
      socket.once("connect", () => {
        const uid = Buffer.from(String(process.getuid?.() ?? 0)).toString("hex");
        socket.write(`\0AUTH EXTERNAL ${uid}\r\n`);
      });
      await promise;
      off();
      if (guid !== null && conn.#guid !== guid) throw new Error("D-Bus server guid mismatch");
      const [name] = await conn.call({
        destination: BUS,
        path: "/org/freedesktop/DBus",
        interface: BUS,
        member: "Hello",
      });
      conn.#uniqueName = name as string;
      return conn;
    } catch (e) {
      conn.#teardown(e as Error);
      throw e;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  get uniqueName(): string {
    return this.#uniqueName;
  }

  get isClosed(): boolean {
    return this.#closed !== null;
  }

  /** Called once when the connection ends: `err` null for a local close() or a clean EOF. */
  onClose(listener: (err: Error | null) => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  /** Signals delivered to this connection (broadcasts need a match rule, see {@link addMatch}). */
  onSignal(listener: (m: Message) => void): () => void {
    this.#signalListeners.add(listener);
    return () => this.#signalListeners.delete(listener);
  }

  /** Call a method; resolves with the reply body, rejects with a {@link DBusError}. */
  call(r: CallRequest): Promise<DBusValue[]> {
    const { promise, resolve, reject } = Promise.withResolvers<DBusValue[]>();
    if (this.#closed) {
      reject(new DBusError(DBusErrors.Disconnected, "not connected"));
      return promise;
    }
    let serial: number;
    try {
      serial = this.#send({
        type: MessageType.MethodCall,
        flags: 0,
        destination: r.destination,
        path: r.path,
        interface: r.interface,
        member: r.member,
        signature: r.signature ?? "",
        body: r.body ?? [],
      });
    } catch (e) {
      reject(e as Error);
      return promise;
    }
    const timer = setTimeout(() => {
      this.#pending.delete(serial);
      reject(new DBusError(DBusErrors.NoReply, `no reply to ${r.member}`));
    }, r.timeoutMs ?? CALL_TIMEOUT_MS);
    timer.unref?.();
    this.#pending.set(serial, { resolve, reject, timer });
    return promise;
  }

  /** org.freedesktop.DBus.RequestName; resolves with the bus's reply code (1 = primary owner). */
  async requestName(name: string, flags: number): Promise<number> {
    const [code] = await this.call({
      destination: BUS,
      path: "/org/freedesktop/DBus",
      interface: BUS,
      member: "RequestName",
      signature: "su",
      body: [name, flags],
    });
    return code as number;
  }

  async addMatch(rule: string): Promise<void> {
    await this.call({
      destination: BUS,
      path: "/org/freedesktop/DBus",
      interface: BUS,
      member: "AddMatch",
      signature: "s",
      body: [rule],
    });
  }

  emitSignal(
    path: string,
    iface: string,
    member: string,
    signature = "",
    body: DBusValue[] = [],
  ): void {
    if (this.#closed) return;
    this.#send({
      type: MessageType.Signal,
      flags: 0,
      path,
      interface: iface,
      member,
      signature,
      body,
    });
  }

  emitPropertiesChanged(
    path: string,
    iface: string,
    changed: Record<string, Variant>,
    invalidated: string[] = [],
  ): void {
    this.emitSignal(path, PROPS, "PropertiesChanged", "sa{sv}as", [iface, changed, invalidated]);
  }

  /** Serve `interfaces` at `path` (replacing what was there). */
  export(path: string, interfaces: readonly DBusInterface[]): void {
    this.#objects.set(path, new Map(interfaces.map((i) => [i.name, i])));
  }

  /** Close the connection (the bus then releases our names); resolves within about half a second. */
  close(): Promise<void> {
    if (this.#closed) return this.#closed;
    const socket = this.#socket;
    const { promise, resolve } = Promise.withResolvers<void>();
    if (socket.destroyed) resolve();
    else {
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, 500);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.end();
    }
    this.#teardown(null, promise);
    return promise;
  }

  #teardown(err: Error | null, done?: Promise<void>): void {
    if (this.#closed) return;
    if (!done) this.#socket.destroy();
    this.#closed = done ?? Promise.resolve();
    this.#onAuth?.(err ?? new Error("D-Bus connection closed during authentication"));
    this.#onAuth = null;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new DBusError(DBusErrors.Disconnected, err?.message ?? "connection closed"));
    }
    this.#pending.clear();
    for (const l of this.#closeListeners) {
      try {
        l(err);
      } catch {
        // A listener's failure must not keep the others from hearing about the close.
      }
    }
    this.#closeListeners.clear();
    this.#signalListeners.clear();
  }

  #send(m: Omit<Message, "serial">): number {
    this.#serial = this.#serial >= 0xffffffff ? 1 : this.#serial + 1;
    const serial = this.#serial;
    this.#socket.write(encodeMessage({ ...m, serial }));
    return serial;
  }

  #onData(chunk: Uint8Array): void {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    try {
      if (!this.#authed) this.#readAuth();
      while (this.#authed && this.#closed === null) {
        const n = frameLength(this.#buf);
        if (n === null || this.#buf.length < n) return;
        const frame = this.#buf.subarray(0, n);
        this.#buf = this.#buf.subarray(n);
        let m: Message;
        try {
          m = decodeMessage(frame);
        } catch {
          // A well-framed message we cannot parse: skip it, the stream is still in sync.
          continue;
        }
        this.#dispatch(m);
      }
    } catch (e) {
      // Framing lost or the server misbehaved during authentication.
      this.#teardown(e as Error);
    }
  }

  #readAuth(): void {
    for (;;) {
      const nl = this.#buf.indexOf(0x0a);
      if (nl < 0) {
        if (this.#buf.length > 4096) throw new Error("D-Bus authentication line too long");
        return;
      }
      const line = Buffer.from(this.#buf.subarray(0, nl)).toString("latin1").replace(/\r$/, "");
      this.#buf = this.#buf.subarray(nl + 1);
      if (line.startsWith("OK ")) {
        this.#guid = line.slice(3).trim();
        this.#socket.write("BEGIN\r\n");
        this.#authed = true;
        this.#onAuth?.(null);
        this.#onAuth = null;
        return;
      }
      throw new Error(`D-Bus authentication failed: ${line}`);
    }
  }

  #dispatch(m: Message): void {
    switch (m.type) {
      case MessageType.MethodReturn:
      case MessageType.Error: {
        const p = this.#pending.get(m.replySerial!);
        if (!p) return;
        this.#pending.delete(m.replySerial!);
        clearTimeout(p.timer);
        if (m.type === MessageType.MethodReturn) p.resolve(m.body);
        else
          p.reject(
            new DBusError(m.errorName!, typeof m.body[0] === "string" ? m.body[0] : m.errorName!),
          );
        return;
      }
      case MessageType.Signal:
        for (const l of this.#signalListeners) {
          try {
            l(m);
          } catch {
            // One listener's failure must not hide the signal from the others.
          }
        }
        return;
      case MessageType.MethodCall:
        void this.#answer(m);
        return;
    }
  }

  async #answer(m: Message): Promise<void> {
    let signature = "";
    let body: DBusValue[] = [];
    let error: DBusError | null = null;
    try {
      [signature, body] = await this.#handle(m);
    } catch (e) {
      error = e instanceof DBusError ? e : new DBusError(DBusErrors.Failed, (e as Error).message);
    }
    if (m.flags & MessageFlag.NoReplyExpected || this.#closed) return;
    const reply = { flags: MessageFlag.NoAutoStart, destination: m.sender, replySerial: m.serial };
    if (!error) {
      try {
        this.#send({ ...reply, type: MessageType.MethodReturn, signature, body });
        return;
      } catch (e) {
        // The handler produced a value that does not fit its signature.
        error = new DBusError(DBusErrors.Failed, (e as Error).message);
      }
    }
    this.#send({
      ...reply,
      type: MessageType.Error,
      errorName: error.errorName,
      signature: "s",
      body: [error.message],
    });
  }

  async #handle(m: Message): Promise<[string, DBusValue[]]> {
    const path = m.path!;
    const member = m.member!;
    const iface = m.interface;
    const args = (sig: string) => {
      if (m.signature !== sig)
        throw new DBusError(
          DBusErrors.InvalidArgs,
          `${member} takes "${sig}", got "${m.signature}"`,
        );
    };
    if (iface === PEER) {
      if (member === "Ping") {
        args("");
        return ["", []];
      }
      if (member === "GetMachineId") {
        args("");
        const id = readMachineId();
        if (!id) throw new DBusError(DBusErrors.Failed, "no machine id");
        return ["s", [id]];
      }
      throw new DBusError(DBusErrors.UnknownMethod, `${PEER} has no method ${member}`);
    }
    if ((iface === INTROSPECTABLE || iface === undefined) && member === "Introspect") {
      args("");
      return ["s", [this.#introspect(path)]];
    }
    const obj = this.#objects.get(path);
    if (!obj) throw new DBusError(DBusErrors.UnknownObject, `no object at ${path}`);
    if (iface === INTROSPECTABLE)
      throw new DBusError(DBusErrors.UnknownMethod, `${INTROSPECTABLE} has no method ${member}`);
    if (iface === PROPS) return this.#properties(obj, m, args);

    let method: MethodDef | undefined;
    if (iface !== undefined) {
      const i = obj.get(iface);
      if (!i) throw new DBusError(DBusErrors.UnknownInterface, `${path} has no interface ${iface}`);
      method = i.methods?.[member];
    } else {
      for (const i of obj.values()) if ((method = i.methods?.[member])) break;
    }
    if (!method)
      throw new DBusError(DBusErrors.UnknownMethod, `no method ${member} on ${iface ?? path}`);
    args(Object.values(method.in ?? {}).join(""));
    const out = (await method.call(m.body, m)) ?? [];
    return [Object.values(method.out ?? {}).join(""), out];
  }

  async #properties(
    obj: Map<string, DBusInterface>,
    m: Message,
    args: (sig: string) => void,
  ): Promise<[string, DBusValue[]]> {
    const standard = (name: string) => name === PROPS || name === INTROSPECTABLE || name === PEER;
    const find = (name: string) => {
      const i = obj.get(name);
      if (!i && !standard(name))
        throw new DBusError(DBusErrors.UnknownInterface, `no interface ${name}`);
      return i;
    };
    const prop = (ifName: string, name: string) => {
      const p = find(ifName)?.properties?.[name];
      if (!p) throw new DBusError(DBusErrors.UnknownProperty, `${ifName} has no property ${name}`);
      return p;
    };
    switch (m.member) {
      case "Get": {
        args("ss");
        const [ifName, name] = m.body as [string, string];
        const p = prop(ifName, name);
        return ["v", [new Variant(p.type, p.get())]];
      }
      case "GetAll": {
        args("s");
        const all = new Map<DBusValue, DBusValue>();
        for (const [name, p] of Object.entries(find(m.body[0] as string)?.properties ?? {}))
          all.set(name, new Variant(p.type, p.get()));
        return ["a{sv}", [all]];
      }
      case "Set": {
        args("ssv");
        const [ifName, name, value] = m.body as [string, string, Variant];
        const p = prop(ifName, name);
        if (!p.set) throw new DBusError(DBusErrors.PropertyReadOnly, `${name} is read-only`);
        if (value.signature !== p.type)
          throw new DBusError(
            DBusErrors.InvalidArgs,
            `${name} is "${p.type}", got "${value.signature}"`,
          );
        await p.set(value.value);
        return ["", []];
      }
    }
    throw new DBusError(DBusErrors.UnknownMethod, `${PROPS} has no method ${m.member}`);
  }

  #introspect(path: string): string {
    const prefix = path === "/" ? "/" : `${path}/`;
    const children = new Set<string>();
    for (const p of this.#objects.keys())
      if (p.startsWith(prefix) && p !== path) children.add(p.slice(prefix.length).split("/")[0]!);
    const obj = this.#objects.get(path);
    if (!obj && children.size === 0)
      throw new DBusError(DBusErrors.UnknownObject, `no object at ${path}`);
    const args = (a: Record<string, string> | undefined, dir?: "in" | "out") =>
      Object.entries(a ?? {})
        .map(
          ([n, t]) =>
            `<arg name="${xmlEscape(n)}" type="${t}"${dir ? ` direction="${dir}"` : ""}/>`,
        )
        .join("");
    let xml =
      '<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"\n' +
      ' "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">\n<node>\n';
    if (obj) {
      xml += STANDARD_XML;
      for (const i of obj.values()) {
        xml += `  <interface name="${xmlEscape(i.name)}">\n`;
        for (const [n, md] of Object.entries(i.methods ?? {}))
          xml += `    <method name="${n}">${args(md.in, "in")}${args(md.out, "out")}</method>\n`;
        for (const [n, sd] of Object.entries(i.signals ?? {}))
          xml += `    <signal name="${n}">${args(sd)}</signal>\n`;
        for (const [n, p] of Object.entries(i.properties ?? {})) {
          const access = p.set ? "readwrite" : "read";
          const note =
            p.emitsChange === false
              ? '<annotation name="org.freedesktop.DBus.Property.EmitsChangedSignal" value="false"/>'
              : "";
          xml += `    <property name="${n}" type="${xmlEscape(p.type)}" access="${access}">${note}</property>\n`;
        }
        xml += "  </interface>\n";
      }
    }
    for (const c of children) xml += `  <node name="${xmlEscape(c)}"/>\n`;
    return `${xml}</node>\n`;
  }
}
