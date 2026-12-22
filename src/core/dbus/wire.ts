/**
 * D-Bus wire format: the type system, marshalling and message framing (D-Bus specification, "Message Protocol").
 * Only what a session-bus client needs; no Unix fd passing.
 *
 * Values in JS:
 * - y n q i u h d: number; b: boolean; s o g: string
 * - x t: bigint when decoded; encoding also accepts a safe-integer number. 64-bit values (MPRIS µs positions and
 *   lengths) stay exact without callers checking ranges.
 * - a: array; ay also accepts a Uint8Array; a{..}: Map when decoded, Map or plain object when encoded
 * - (..): array of the fields; v: {@link Variant}
 */

export class Variant {
  constructor(
    readonly signature: string,
    readonly value: DBusValue,
  ) {}
}

export type DBusValue =
  | number
  | bigint
  | boolean
  | string
  | Uint8Array
  | Variant
  | DBusValue[]
  | Map<DBusValue, DBusValue>
  | { [key: string]: DBusValue };

export const enum MessageType {
  MethodCall = 1,
  MethodReturn = 2,
  Error = 3,
  Signal = 4,
}

export const enum MessageFlag {
  NoReplyExpected = 1,
  NoAutoStart = 2,
}

export interface Message {
  type: MessageType;
  flags: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  /** Body signature, "" for none. */
  signature: string;
  body: DBusValue[];
}

/** Malformed input or a value that does not fit its signature. */
export class WireError extends Error {
  override name = "WireError";
}

/** Spec limits. */
export const MAX_MESSAGE = 1 << 27;
const MAX_ARRAY = 1 << 26;
const MAX_SIGNATURE = 255;
const MAX_CONTAINER_DEPTH = 32;
/** Arrays + structs + variants together. */
const MAX_TOTAL_DEPTH = 64;

// ---- signatures ----

export type TypeNode =
  | { code: "y" | "b" | "n" | "q" | "i" | "u" | "x" | "t" | "d" | "h" | "s" | "o" | "g" | "v" }
  | { code: "a"; elem: TypeNode }
  | { code: "("; fields: TypeNode[] }
  | { code: "{"; key: TypeNode; value: TypeNode };

/** Type codes allowed as dict keys; each one character. */
const BASIC = "ybnqiuxtdhsog";
const sigCache = new Map<string, TypeNode[]>();

/** Parse a signature into its complete types; throws on an invalid one. */
export function parseSignature(sig: string): TypeNode[] {
  const hit = sigCache.get(sig);
  if (hit) return hit;
  if (sig.length > MAX_SIGNATURE) throw new WireError("signature too long");
  const out: TypeNode[] = [];
  const pos = { i: 0 };
  while (pos.i < sig.length) out.push(parseOne(sig, pos, 0, 0));
  if (sigCache.size < 256) sigCache.set(sig, out);
  return out;
}

function parseOne(sig: string, pos: { i: number }, arrays: number, structs: number): TypeNode {
  const c = sig[pos.i++];
  if (c === undefined) throw new WireError(`incomplete signature "${sig}"`);
  if (BASIC.includes(c) || c === "v") return { code: c } as TypeNode;
  if (c === "a") {
    if (arrays >= MAX_CONTAINER_DEPTH) throw new WireError("arrays nested too deeply");
    if (sig[pos.i] === "{") {
      pos.i++;
      const k = sig[pos.i];
      if (k === undefined || !BASIC.includes(k)) throw new WireError(`bad dict key in "${sig}"`);
      const key = parseOne(sig, pos, arrays + 1, structs + 1);
      const value = parseOne(sig, pos, arrays + 1, structs + 1);
      if (sig[pos.i++] !== "}") throw new WireError(`bad dict entry in "${sig}"`);
      return { code: "{", key, value };
    }
    return { code: "a", elem: parseOne(sig, pos, arrays + 1, structs) };
  }
  if (c === "(") {
    if (structs >= MAX_CONTAINER_DEPTH) throw new WireError("structs nested too deeply");
    const fields: TypeNode[] = [];
    while (sig[pos.i] !== ")") fields.push(parseOne(sig, pos, arrays, structs + 1));
    pos.i++;
    if (fields.length === 0) throw new WireError(`empty struct in "${sig}"`);
    return { code: "(", fields };
  }
  throw new WireError(`bad type code ${JSON.stringify(c)} in "${sig}"`);
}

/** A valid signature holding exactly one complete type (what a variant carries). */
function isSingleType(sig: string): boolean {
  try {
    return parseSignature(sig).length === 1;
  } catch {
    return false;
  }
}

function alignOf(t: TypeNode): number {
  switch (t.code) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "x":
    case "t":
    case "d":
    case "(":
      return 8;
    // "{" stands for the whole a{..} array: 4, like any array.
    default:
      return 4;
  }
}

const OBJECT_PATH = /^\/$|^(\/[A-Za-z0-9_]+)+$/;
export const isObjectPath = (s: string) => OBJECT_PATH.test(s);

// ---- marshalling ----

const utf8 = new TextEncoder();
const utf8Strict = new TextDecoder("utf-8", { fatal: true });

class Writer {
  buf = new Uint8Array(256);
  view = new DataView(this.buf.buffer);
  len = 0;

  ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    if (size > MAX_MESSAGE * 2) throw new WireError("message too large");
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  align(n: number): void {
    const pad = (n - (this.len % n)) % n;
    this.ensure(pad);
    this.buf.fill(0, this.len, this.len + pad);
    this.len += pad;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v;
  }

  u32(v: number): void {
    this.align(4);
    this.ensure(4);
    this.view.setUint32(this.len, v, true);
    this.len += 4;
  }

  value(t: TypeNode, v: DBusValue, depth: number): void {
    if (depth > MAX_TOTAL_DEPTH) throw new WireError("value nested too deeply");
    switch (t.code) {
      case "y":
        this.u8(int(v, 0, 0xff, "y"));
        return;
      case "b":
        if (typeof v !== "boolean") throw mismatch("b", v);
        this.u32(v ? 1 : 0);
        return;
      case "n":
      case "q": {
        const n = t.code === "n" ? int(v, -0x8000, 0x7fff, "n") : int(v, 0, 0xffff, "q");
        this.align(2);
        this.ensure(2);
        if (t.code === "n") this.view.setInt16(this.len, n, true);
        else this.view.setUint16(this.len, n, true);
        this.len += 2;
        return;
      }
      case "i": {
        const n = int(v, -0x80000000, 0x7fffffff, "i");
        this.align(4);
        this.ensure(4);
        this.view.setInt32(this.len, n, true);
        this.len += 4;
        return;
      }
      case "u":
      case "h":
        this.u32(int(v, 0, 0xffffffff, t.code));
        return;
      case "x":
      case "t": {
        const b = big(v, t.code);
        this.align(8);
        this.ensure(8);
        if (t.code === "x") this.view.setBigInt64(this.len, b, true);
        else this.view.setBigUint64(this.len, b, true);
        this.len += 8;
        return;
      }
      case "d":
        if (typeof v !== "number") throw mismatch("d", v);
        this.align(8);
        this.ensure(8);
        this.view.setFloat64(this.len, v, true);
        this.len += 8;
        return;
      case "s":
      case "o": {
        if (typeof v !== "string") throw mismatch(t.code, v);
        if (t.code === "o" && !isObjectPath(v)) throw new WireError(`invalid object path "${v}"`);
        if (v.includes("\0")) throw new WireError("string contains NUL");
        const b = utf8.encode(v);
        this.u32(b.length);
        this.bytes(b);
        this.u8(0);
        return;
      }
      case "g": {
        if (typeof v !== "string") throw mismatch("g", v);
        parseSignature(v);
        this.u8(v.length);
        this.bytes(utf8.encode(v));
        this.u8(0);
        return;
      }
      case "v": {
        if (!(v instanceof Variant)) throw mismatch("v", v);
        if (!isSingleType(v.signature))
          throw new WireError(`variant needs a single complete type, got "${v.signature}"`);
        this.value({ code: "g" }, v.signature, depth);
        this.value(parseSignature(v.signature)[0]!, v.value, depth + 1);
        return;
      }
      case "(": {
        if (!Array.isArray(v) || v.length !== t.fields.length) throw mismatch("struct", v);
        this.align(8);
        t.fields.forEach((f, i) => this.value(f, v[i]!, depth + 1));
        return;
      }
      case "a":
      case "{": {
        this.u32(0);
        const lenAt = this.len - 4;
        const elemAlign = t.code === "{" ? 8 : alignOf(t.elem);
        this.align(elemAlign);
        const start = this.len;
        if (t.code === "{") {
          const entries =
            v instanceof Map ? v.entries() : isPlainObject(v) ? Object.entries(v) : null;
          if (!entries) throw mismatch("dict", v);
          for (const [k, val] of entries) {
            this.align(8);
            this.value(t.key, k, depth + 1);
            this.value(t.value, val, depth + 1);
          }
        } else if (v instanceof Uint8Array && t.elem.code === "y") {
          this.bytes(v);
        } else {
          if (!Array.isArray(v)) throw mismatch("array", v);
          for (const e of v) this.value(t.elem, e, depth + 1);
        }
        const n = this.len - start;
        if (n > MAX_ARRAY) throw new WireError("array too large");
        this.view.setUint32(lenAt, n, true);
        return;
      }
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, DBusValue> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    !(v instanceof Uint8Array) &&
    !(v instanceof Variant)
  );
}

function mismatch(sig: string, v: unknown): WireError {
  return new WireError(`expected ${sig}, got ${v === null ? "null" : typeof v}`);
}

function int(v: DBusValue, min: number, max: number, sig: string): number {
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
    throw new WireError(`${String(v)} is not a valid ${sig}`);
  return n;
}

function big(v: DBusValue, sig: "x" | "t"): bigint {
  let b: bigint;
  if (typeof v === "bigint") b = v;
  else if (typeof v === "number" && Number.isSafeInteger(v)) b = BigInt(v);
  else throw new WireError(`${String(v)} is not a valid ${sig}`);
  const ok = sig === "x" ? BigInt.asIntN(64, b) === b : BigInt.asUintN(64, b) === b;
  if (!ok) throw new WireError(`${b} is out of range for ${sig}`);
  return b;
}

/** Marshal `values` per `sig` as a little-endian body starting at an 8-aligned offset. */
export function marshal(sig: string, values: readonly DBusValue[]): Uint8Array {
  const w = new Writer();
  writeBody(w, sig, values);
  return w.buf.slice(0, w.len);
}

function writeBody(w: Writer, sig: string, values: readonly DBusValue[]): void {
  const types = parseSignature(sig);
  if (types.length !== values.length)
    throw new WireError(`signature "${sig}" has ${types.length} values, got ${values.length}`);
  types.forEach((t, i) => w.value(t, values[i]!, 0));
}

class Reader {
  readonly view: DataView;
  pos: number;

  constructor(
    readonly buf: Uint8Array,
    readonly little: boolean,
    /** Offset alignment is relative to (the message start). */
    readonly base: number,
    start: number,
    readonly end: number,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
  }

  need(n: number): void {
    if (this.pos + n > this.end) throw new WireError("truncated data");
  }

  align(n: number): void {
    const pad = (n - ((this.pos - this.base) % n)) % n;
    this.need(pad);
    for (let i = 0; i < pad; i++)
      if (this.buf[this.pos + i] !== 0) throw new WireError("non-zero padding");
    this.pos += pad;
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  u32(): number {
    this.align(4);
    this.need(4);
    const v = this.view.getUint32(this.pos, this.little);
    this.pos += 4;
    return v;
  }

  text(n: number): string {
    this.need(n + 1);
    const bytes = this.buf.subarray(this.pos, this.pos + n);
    if (this.buf[this.pos + n] !== 0) throw new WireError("string not NUL-terminated");
    if (bytes.includes(0)) throw new WireError("string contains NUL");
    let s: string;
    try {
      s = utf8Strict.decode(bytes);
    } catch {
      throw new WireError("string is not valid UTF-8");
    }
    this.pos += n + 1;
    return s;
  }

  value(t: TypeNode, depth: number): DBusValue {
    if (depth > MAX_TOTAL_DEPTH) throw new WireError("value nested too deeply");
    const v = this.view;
    switch (t.code) {
      case "y":
        return this.u8();
      case "b": {
        const n = this.u32();
        if (n > 1) throw new WireError(`invalid boolean ${n}`);
        return n === 1;
      }
      case "n":
      case "q": {
        this.align(2);
        this.need(2);
        const n =
          t.code === "n" ? v.getInt16(this.pos, this.little) : v.getUint16(this.pos, this.little);
        this.pos += 2;
        return n;
      }
      case "i": {
        this.align(4);
        this.need(4);
        const n = v.getInt32(this.pos, this.little);
        this.pos += 4;
        return n;
      }
      case "u":
      case "h":
        return this.u32();
      case "x":
      case "t":
      case "d": {
        this.align(8);
        this.need(8);
        const n =
          t.code === "x"
            ? v.getBigInt64(this.pos, this.little)
            : t.code === "t"
              ? v.getBigUint64(this.pos, this.little)
              : v.getFloat64(this.pos, this.little);
        this.pos += 8;
        return n;
      }
      case "s":
      case "o": {
        const s = this.text(this.u32());
        if (t.code === "o" && !isObjectPath(s)) throw new WireError(`invalid object path "${s}"`);
        return s;
      }
      case "g": {
        const s = this.text(this.u8());
        parseSignature(s);
        return s;
      }
      case "v": {
        const sig = this.text(this.u8());
        if (!isSingleType(sig)) throw new WireError(`invalid variant signature "${sig}"`);
        return new Variant(sig, this.value(parseSignature(sig)[0]!, depth + 1));
      }
      case "(": {
        this.align(8);
        return t.fields.map((f) => this.value(f, depth + 1));
      }
      case "a":
      case "{": {
        const n = this.u32();
        if (n > MAX_ARRAY) throw new WireError("array too large");
        this.align(t.code === "{" ? 8 : alignOf(t.elem));
        const end = this.pos + n;
        if (end > this.end) throw new WireError("truncated array");
        if (t.code === "{") {
          const m = new Map<DBusValue, DBusValue>();
          while (this.pos < end) {
            this.align(8);
            const k = this.value(t.key, depth + 1);
            m.set(k, this.value(t.value, depth + 1));
          }
          if (this.pos !== end) throw new WireError("array length mismatch");
          return m;
        }
        const out: DBusValue[] = [];
        while (this.pos < end) out.push(this.value(t.elem, depth + 1));
        if (this.pos !== end) throw new WireError("array length mismatch");
        return out;
      }
    }
  }
}

/** Unmarshal a body that starts at an 8-aligned offset of a message in the given byte order. */
export function unmarshal(sig: string, bytes: Uint8Array, little = true): DBusValue[] {
  const r = new Reader(bytes, little, 0, 0, bytes.length);
  const out = parseSignature(sig).map((t) => r.value(t, 0));
  if (r.pos !== bytes.length) throw new WireError("trailing bytes after body");
  return out;
}

// ---- messages ----

const enum Field {
  Path = 1,
  Interface = 2,
  Member = 3,
  ErrorName = 4,
  ReplySerial = 5,
  Destination = 6,
  Sender = 7,
  Signature = 8,
  UnixFds = 9,
}

const FIELD_SIG: Record<number, string> = {
  [Field.Path]: "o",
  [Field.Interface]: "s",
  [Field.Member]: "s",
  [Field.ErrorName]: "s",
  [Field.ReplySerial]: "u",
  [Field.Destination]: "s",
  [Field.Sender]: "s",
  [Field.Signature]: "g",
  [Field.UnixFds]: "u",
};

const HEADER_FIELDS = parseSignature("a(yv)")[0]!;

/** Serialize a message (always little-endian). */
export function encodeMessage(m: Message): Uint8Array {
  if (!Number.isInteger(m.serial) || m.serial < 1 || m.serial > 0xffffffff)
    throw new WireError("serial must be a non-zero u32");
  const fields: DBusValue[] = [];
  const add = (code: Field, v: string | number | undefined) => {
    if (v !== undefined) fields.push([code, new Variant(FIELD_SIG[code]!, v)]);
  };
  add(Field.Path, m.path);
  add(Field.Interface, m.interface);
  add(Field.Member, m.member);
  add(Field.ErrorName, m.errorName);
  add(Field.ReplySerial, m.replySerial);
  add(Field.Destination, m.destination);
  add(Field.Sender, m.sender);
  if (m.signature !== "") add(Field.Signature, m.signature);
  checkRequired(m);

  const w = new Writer();
  w.u8(0x6c);
  w.u8(m.type);
  w.u8(m.flags);
  w.u8(1);
  w.u32(0);
  w.u32(m.serial);
  w.value(HEADER_FIELDS, fields, 0);
  w.align(8);
  const bodyStart = w.len;
  writeBody(w, m.signature, m.body);
  const total = w.len;
  if (total > MAX_MESSAGE) throw new WireError("message too large");
  w.view.setUint32(4, total - bodyStart, true);
  return w.buf.slice(0, total);
}

function checkRequired(
  m: Pick<Message, "type" | "path" | "member" | "interface" | "errorName" | "replySerial">,
) {
  const missing =
    m.type === MessageType.MethodCall
      ? !m.path || !m.member
      : m.type === MessageType.Signal
        ? !m.path || !m.member || !m.interface
        : m.type === MessageType.Error
          ? !m.errorName || m.replySerial === undefined
          : m.type === MessageType.MethodReturn
            ? m.replySerial === undefined
            : false;
  if (missing) throw new WireError(`message of type ${m.type} lacks a required header field`);
}

/**
 * Total length of the message at the start of `buf`, null while fewer than its 16 fixed bytes are there. Throws when
 * the header is not D-Bus or announces more than the spec allows, so a stream reader never buffers unbounded garbage.
 */
export function frameLength(buf: Uint8Array): number | null {
  if (buf.length < 16) return null;
  const e = buf[0];
  if (e !== 0x6c && e !== 0x42) throw new WireError("bad endianness byte");
  if (buf[3] !== 1) throw new WireError(`unsupported protocol version ${buf[3]}`);
  const v = new DataView(buf.buffer, buf.byteOffset, 16);
  const little = e === 0x6c;
  const body = v.getUint32(4, little);
  const fields = v.getUint32(12, little);
  if (body > MAX_MESSAGE || fields > MAX_MESSAGE) throw new WireError("message too large");
  // The header is padded to 8 bytes before the body.
  const total = ((16 + fields + 7) & ~7) + body;
  if (total > MAX_MESSAGE) throw new WireError("message too large");
  return total;
}

/** Parse one complete message (exactly `frameLength` bytes). Unknown header fields are skipped. */
export function decodeMessage(buf: Uint8Array): Message {
  const total = frameLength(buf);
  if (total === null || total !== buf.length) throw new WireError("incomplete message");
  const little = buf[0] === 0x6c;
  const r = new Reader(buf, little, 0, 4, buf.length);
  const bodyLen = r.u32();
  const serial = r.u32();
  if (serial === 0) throw new WireError("serial 0");
  const fields = r.value(HEADER_FIELDS, 0) as [number, Variant][];
  r.align(8);
  if (r.pos + bodyLen !== buf.length) throw new WireError("body length mismatch");

  const m: Message = {
    type: buf[1]! as MessageType,
    flags: buf[2]!,
    serial,
    signature: "",
    body: [],
  };
  for (const [code, v] of fields) {
    const want = FIELD_SIG[code];
    if (want === undefined) continue;
    if (v.signature !== want) throw new WireError(`header field ${code} has type ${v.signature}`);
    const val = v.value as string & number;
    switch (code) {
      case Field.Path:
        m.path = val;
        break;
      case Field.Interface:
        m.interface = val;
        break;
      case Field.Member:
        m.member = val;
        break;
      case Field.ErrorName:
        m.errorName = val;
        break;
      case Field.ReplySerial:
        m.replySerial = val;
        break;
      case Field.Destination:
        m.destination = val;
        break;
      case Field.Sender:
        m.sender = val;
        break;
      case Field.Signature:
        m.signature = val;
        break;
      case Field.UnixFds:
        if (val !== 0) throw new WireError("Unix fds were not negotiated");
        break;
    }
  }
  checkRequired(m);
  const body = new Reader(buf, little, r.pos, r.pos, buf.length);
  m.body = parseSignature(m.signature).map((t) => body.value(t, 0));
  if (body.pos !== buf.length) throw new WireError("trailing bytes after body");
  return m;
}
