import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MinisignError, verifyMinisign } from "../../../src/core/minisign.ts";

// Vectors made with minisign 2.0.1 and a throwaway key (test.pub; its secret half was discarded).
const dir = join(import.meta.dir, "../../fixtures/minisign");
const fixture = (name: string) => readFileSync(join(dir, name), "utf8");
const pub = fixture("test.pub");
const message = new Uint8Array(readFileSync(join(dir, "message.txt")));
const prehashed = fixture("message.txt.minisig");
const legacy = fixture("message.txt.legacy.minisig");

/** Replace line `index` of a signature file. */
const withLine = (sig: string, index: number, line: string) => {
  const lines = sig.split("\n");
  lines[index] = line;
  return lines.join("\n");
};

describe("verifyMinisign", () => {
  test("verifies the prehashed ED format and returns the trusted comment", () => {
    expect(verifyMinisign(pub, message, prehashed)).toEqual({
      trustedComment: "wv test prehashed",
    });
  });

  test("verifies the legacy Ed format", () => {
    expect(verifyMinisign(pub, message, legacy)).toEqual({ trustedComment: "wv test legacy" });
  });

  test("accepts the bare base64 key line", () => {
    const line = pub.trim().split("\n")[1] ?? "";
    expect(verifyMinisign(line, message, prehashed).trustedComment).toBe("wv test prehashed");
  });

  test("rejects a tampered message", () => {
    const tampered = new TextEncoder().encode("hello wv manifesT\n");
    expect(() => verifyMinisign(pub, tampered, prehashed)).toThrow("signature verification failed");
    expect(() => verifyMinisign(pub, tampered, legacy)).toThrow("signature verification failed");
  });

  test("rejects a signature from another key", () => {
    expect(() => verifyMinisign(fixture("other.pub"), message, prehashed)).toThrow(
      /signature was made with key 48606FBEC89DC9FD, expected /,
    );
  });

  test("rejects a forged key id", () => {
    // Same signature bytes, key id rewritten to the other key's: the id check passes, Ed25519 doesn't.
    const other = Buffer.from(fixture("other.pub").trim().split("\n")[1] ?? "", "base64");
    const raw = Buffer.from(prehashed.split("\n")[1] ?? "", "base64");
    other.subarray(2, 10).copy(raw, 2);
    expect(() =>
      verifyMinisign(fixture("other.pub"), message, withLine(prehashed, 1, raw.toString("base64"))),
    ).toThrow("signature verification failed");
  });

  test("rejects a tampered trusted comment", () => {
    const sig = withLine(prehashed, 2, "trusted comment: wv test prehashed, honest");
    expect(() => verifyMinisign(pub, message, sig)).toThrow(
      "trusted comment signature verification failed",
    );
  });

  test("rejects malformed input", () => {
    expect(() => verifyMinisign(pub, message, "")).toThrow(MinisignError);
    expect(() => verifyMinisign(pub, message, withLine(prehashed, 2, "no comment"))).toThrow(
      "signature lacks a trusted comment",
    );
    expect(() => verifyMinisign(pub, message, withLine(prehashed, 1, "!!!"))).toThrow(
      "signature is not base64",
    );
    expect(() => verifyMinisign("RWQ=", message, prehashed)).toThrow("malformed public key");
  });
});
