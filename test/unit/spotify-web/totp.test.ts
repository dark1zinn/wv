import { describe, expect, test } from "bun:test";
import {
  base32Decode,
  base32Encode,
  deobfuscateSecret,
  totp,
} from "../../../src/providers/spotify-web/totp.ts";

const RFC_KEY = new TextEncoder().encode("12345678901234567890");

describe("totp", () => {
  // RFC 6238 Appendix B, SHA-1 column.
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [seconds, code] of vectors)
    test(`RFC 6238 SHA-1 vector at T=${seconds}`, () => {
      expect(totp(RFC_KEY, seconds * 1000, 8)).toBe(code);
    });

  test("defaults to 6 digits with leading zeros kept", () => {
    expect(totp(RFC_KEY, 59_000)).toBe("287082");
    expect(totp(RFC_KEY, 1111111109_000)).toBe("081804");
  });
});

describe("base32", () => {
  // RFC 4648 §10.
  const vectors: [string, string][] = [
    ["", ""],
    ["f", "MY======"],
    ["fo", "MZXQ===="],
    ["foo", "MZXW6==="],
    ["foob", "MZXW6YQ="],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI======"],
  ];
  for (const [plain, encoded] of vectors)
    test(`"${plain}" ↔ "${encoded}"`, () => {
      expect(base32Encode(new TextEncoder().encode(plain))).toBe(encoded);
      expect(new TextDecoder().decode(base32Decode(encoded))).toBe(plain);
    });

  test("decodes without padding and in lower case; rejects foreign characters", () => {
    expect(new TextDecoder().decode(base32Decode("mzxw6ytboi"))).toBe("foobar");
    expect(() => base32Decode("MZ1W")).toThrow("invalid base32");
  });
});

test("deobfuscateSecret derives the web player's v61 key", () => {
  const key = deobfuscateSecret(`,7/*F("rLJ2oxaKL^f+E1xvP@N`);
  expect(base32Encode(key)).toBe(
    "GM3TMMJTGYZTQNZVGM4DINJZHA4TGOBYGMZTCMRTGEYDSMJRHE4TEOBUG4YTCMRUGQ4DQOJUGQYTAMRRGA2TCMJSHE3TCMBY",
  );
  expect(deobfuscateSecret([44, 55, 47])).toEqual(deobfuscateSecret(",7/"));
});
