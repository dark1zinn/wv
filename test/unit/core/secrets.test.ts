import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../../../src/core/log.ts";
import { fileStore, openSecrets, type SecretStore } from "../../../src/core/secrets.ts";

const tmpFile = () => join(mkdtempSync(join(tmpdir(), "wv-sec-")), "data", "secrets.json");

test("file store round-trips and stays 0600", async () => {
  const file = tmpFile();
  const s = fileStore(file);
  expect(await s.get("ytmusic:cookies")).toBeNull();
  await s.set("ytmusic:cookies", "a=b");
  await s.set("spotify-api:tokens", "{}");
  expect(await s.get("ytmusic:cookies")).toBe("a=b");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await s.delete("ytmusic:cookies")).toBe(true);
  expect(await s.delete("ytmusic:cookies")).toBe(false);
  expect(await fileStore(file).get("spotify-api:tokens")).toBe("{}");
});

test("openSecrets falls back to the file store when the keyring throws, and warns", async () => {
  const warnings: string[] = [];
  const log = createLogger({ sinks: [{ write: (l) => warnings.push(l) }] });
  const broken: SecretStore = {
    backend: "keyring",
    get: () => Promise.reject(new Error("libsecret not available")),
    set: () => Promise.reject(new Error("x")),
    delete: () => Promise.reject(new Error("x")),
  };
  const s = await openSecrets({ file: tmpFile(), log, keyring: broken });
  expect(s.backend).toBe("file");
  expect(warnings.join("")).toContain("libsecret not available");
});

test("secrets saved to the file while the keyring was down move into the keyring", async () => {
  const file = tmpFile();
  await fileStore(file).set("ytmusic:cookies", "new");
  const mem = new Map<string, string>([["ytmusic:cookies", "old"]]);
  const keyring: SecretStore = {
    backend: "keyring",
    get: async (n) => mem.get(n) ?? null,
    set: async (n, v) => void mem.set(n, v),
    delete: async (n) => mem.delete(n),
  };
  const s = await openSecrets({ file, log: createLogger({ sinks: [] }), keyring });
  expect(await s.get("ytmusic:cookies")).toBe("new");
  expect(await Bun.file(file).exists()).toBe(false);
});

test("openSecrets keeps a working keyring", async () => {
  const mem = new Map<string, string>();
  const keyring: SecretStore = {
    backend: "keyring",
    get: async (n) => mem.get(n) ?? null,
    set: async (n, v) => void mem.set(n, v),
    delete: async (n) => mem.delete(n),
  };
  const s = await openSecrets({ file: tmpFile(), log: createLogger({ sinks: [] }), keyring });
  expect(s).toBe(keyring);
});
