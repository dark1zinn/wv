import { createHmac } from "node:crypto";

/** TOTP (RFC 6238, HMAC-SHA-1) and the base32 key encoding the spotify-web manifest stores secrets in. */

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 decode; padding optional, case-insensitive. Throws on characters outside the alphabet. */
export function base32Decode(text: string): Uint8Array {
  const s = text.replace(/=+$/, "").toUpperCase();
  const out = new Uint8Array(Math.floor((s.length * 5) / 8));
  let bits = 0;
  let acc = 0;
  let n = 0;
  for (const ch of s) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error(`invalid base32 character "${ch}"`);
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** RFC 4648 base32 encode with `=` padding. */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out.padEnd(Math.ceil(out.length / 8) * 8, "=");
}

/** RFC 6238 TOTP of `key` at `timeMs` (epoch ms): SHA-1, `digits` digits (default 6), 30 s period. */
export function totp(key: Uint8Array, timeMs: number, digits = 6): string {
  const counter = Math.floor(timeMs / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", key).update(msg).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const code = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(code % 10 ** digits).padStart(digits, "0");
}

/**
 * The HMAC key the web player derives from an obfuscated secret in its bundle (a string, or an array of char codes):
 * each char code XOR `(i % 33) + 9`, the results written as decimal numbers and joined, and that digit string's
 * UTF-8 bytes are the key.
 */
export function deobfuscateSecret(secret: string | readonly number[]): Uint8Array {
  const codes =
    typeof secret === "string" ? Array.from(secret, (_, i) => secret.charCodeAt(i)) : secret;
  let digits = "";
  for (let i = 0; i < codes.length; i++) digits += String((codes[i] ?? 0) ^ ((i % 33) + 9));
  return new TextEncoder().encode(digits);
}
