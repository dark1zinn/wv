import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

/** NDJSON logger with secret redaction (PLAN §22) and size-based rotation (10 MB × 5, PLAN §13). */

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
}

export interface LogSink {
  write(line: string): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  sinks: LogSink[];
  bindings?: LogFields;
  now?: () => number;
}

const SECRET_KEY =
  /^(authorization|cookie|cookies|set-cookie|sp_dc|sapisid.*|__secure-\dpapisid|access_?token|refresh_?token|code|code_verifier|client_secret|password|secret|token)$/i;
const SECRET_QUERY: Record<string, true> = {
  sig: true,
  signature: true,
  token: true,
  access_token: true,
  refresh_token: true,
  code: true,
  code_verifier: true,
  totp: true,
  totpserver: true,
};
const REDACTED = "[redacted]";
const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/g;
const HEADER_RE = /\b(authorization|cookie)\s*:\s*[^\r\n]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/g;
const COOKIE_PAIR_RE = /\b(sp_dc|SAPISID|__Secure-\dPAPISID|SID|HSID|SSID)=[^;\s]+/g;

function redactUrl(url: string): string {
  const q = url.indexOf("?");
  if (q < 0) return url;
  const hash = url.indexOf("#", q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  const params = query.split("&").map((pair) => {
    const eq = pair.indexOf("=");
    const name = eq < 0 ? pair : pair.slice(0, eq);
    return eq >= 0 && Object.hasOwn(SECRET_QUERY, name.toLowerCase())
      ? `${name}=${REDACTED}`
      : pair;
  });
  return url.slice(0, q + 1) + params.join("&") + (hash < 0 ? "" : url.slice(hash));
}

/** Redact secrets from free text: URLs with secret query params, auth headers, bearer tokens, session cookies. */
export function redactText(s: string): string {
  return s
    .replace(HEADER_RE, (_m, name: string) => `${name}: ${REDACTED}`)
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(COOKIE_PAIR_RE, (_m, name: string) => `${name}=${REDACTED}`)
    .replace(URL_RE, redactUrl);
}

/** Deep-redact a value. Keys that name secrets lose their value entirely; strings are scrubbed. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack && redactText(value.stack),
    };
  }
  if (Array.isArray(value)) return value.map((x) => redact(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

export function createLogger(opts: LoggerOptions): Logger {
  const min = LEVELS[opts.level ?? "info"];
  const now = opts.now ?? Date.now;
  const bindings = opts.bindings ?? {};
  const emit = (level: LogLevel, msg: string, fields?: LogFields) => {
    if (LEVELS[level] < min) return;
    const record = redact({ t: new Date(now()).toISOString(), level, msg, ...bindings, ...fields });
    const line = `${JSON.stringify(record)}\n`;
    for (const sink of opts.sinks) sink.write(line);
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (b) => createLogger({ ...opts, bindings: { ...bindings, ...b } }),
  };
}

/** Append-only file sink rotating `file` → `file.1` … `file.<keep>` once it exceeds `maxBytes`. */
export function rotatingFileSink(file: string, maxBytes = 10 * 1024 * 1024, keep = 5): LogSink {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    // First run: the file doesn't exist yet.
  }
  const rotate = () => {
    rmSync(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      try {
        renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      } catch {
        // Gaps in the rotation chain are fine.
      }
    }
    renameSync(file, `${file}.1`);
    size = 0;
  };
  return {
    write(line) {
      const bytes = Buffer.byteLength(line);
      if (size > 0 && size + bytes > maxBytes) rotate();
      appendFileSync(file, line, { mode: 0o600 });
      size += bytes;
    },
  };
}

export const nullLogger: Logger = createLogger({ sinks: [] });
