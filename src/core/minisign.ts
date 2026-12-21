import { createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * Minisign signature verification (PLAN §22), Ed25519 only: the prehashed `ED` format (signature over the BLAKE2b-512
 * of the message, minisign's default for Ed25519 keys) and the legacy `Ed` format (signature over the message itself).
 * Format: https://jedisct1.github.io/minisign/#signature-format
 */

const KEY_ALG = "Ed";
const KEY_ID_LEN = 8;
const PK_LEN = 32;
const SIG_LEN = 64;
const TRUSTED_PREFIX = "trusted comment: ";

export class MinisignError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MinisignError";
  }
}

function decodeBase64(text: string, what: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new MinisignError(`${what} is not base64`);
  return Buffer.from(text, "base64");
}

/** Key ids print the way minisign shows them: the little-endian u64 in upper-case hex. */
const hexId = (id: Uint8Array) => Buffer.from(id).reverse().toString("hex").toUpperCase();

/** The base64 key line of a `.pub` file, or the line itself. */
function keyLine(publicKey: string): string {
  const lines = publicKey
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("untrusted comment:"));
  if (lines.length !== 1 || !lines[0]) throw new MinisignError("malformed public key");
  return lines[0];
}

function parsePublicKey(publicKey: string): { id: Uint8Array; key: KeyObject } {
  const raw = decodeBase64(keyLine(publicKey), "public key");
  if (raw.length !== 2 + KEY_ID_LEN + PK_LEN) throw new MinisignError("malformed public key");
  if (Buffer.from(raw.subarray(0, 2)).toString("latin1") !== KEY_ALG) {
    throw new MinisignError("unsupported public key algorithm (expected Ed25519)");
  }
  const x = Buffer.from(raw.subarray(2 + KEY_ID_LEN)).toString("base64url");
  return {
    id: raw.subarray(2, 2 + KEY_ID_LEN),
    key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }),
  };
}

/**
 * Verify a minisign `signature` (the `.minisig` file text) of `message` against `publicKey` (the `.pub` file text or
 * its base64 key line). Checks the key id, the signature and the global signature over the trusted comment; returns the
 * trusted comment and throws `MinisignError` on any failure.
 */
export function verifyMinisign(
  publicKey: string,
  message: Uint8Array,
  signature: string,
): { trustedComment: string } {
  const pk = parsePublicKey(publicKey);

  const lines = signature.replace(/\r\n/g, "\n").split("\n");
  if (lines.length < 4 || !lines[0]?.startsWith("untrusted comment:")) {
    throw new MinisignError("malformed signature file");
  }
  const sigLine = lines[1]?.trim() ?? "";
  const trustedLine = lines[2] ?? "";
  const globalLine = lines[3]?.trim() ?? "";
  if (!trustedLine.startsWith(TRUSTED_PREFIX))
    throw new MinisignError("signature lacks a trusted comment");
  const trustedComment = trustedLine.slice(TRUSTED_PREFIX.length);

  const sigRaw = decodeBase64(sigLine, "signature");
  if (sigRaw.length !== 2 + KEY_ID_LEN + SIG_LEN) throw new MinisignError("malformed signature");
  const alg = Buffer.from(sigRaw.subarray(0, 2)).toString("latin1");
  if (alg !== "ED" && alg !== "Ed")
    throw new MinisignError(`unsupported signature algorithm "${alg}"`);
  const sigId = sigRaw.subarray(2, 2 + KEY_ID_LEN);
  if (!Buffer.from(sigId).equals(pk.id)) {
    throw new MinisignError(
      `signature was made with key ${hexId(sigId)}, expected ${hexId(pk.id)}`,
    );
  }
  const sig = sigRaw.subarray(2 + KEY_ID_LEN);

  const signed =
    alg === "ED" ? new Bun.CryptoHasher("blake2b512").update(message).digest() : message;
  if (!verify(null, signed, pk.key, sig)) throw new MinisignError("signature verification failed");

  const globalSig = decodeBase64(globalLine, "global signature");
  if (globalSig.length !== SIG_LEN) throw new MinisignError("malformed global signature");
  const globalMsg = Buffer.concat([sig, Buffer.from(trustedComment, "utf8")]);
  if (!verify(null, globalMsg, pk.key, globalSig)) {
    throw new MinisignError("trusted comment signature verification failed");
  }
  return { trustedComment };
}
