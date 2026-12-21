import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as v from "valibot";
import type { Logger } from "./log.ts";

/**
 * Secret storage (PLAN §22): the OS keyring via `Bun.secrets` (service "wv"), falling back to a 0600 JSON file
 * when no keyring is reachable (headless box, no Secret Service on D-Bus).
 */
export interface SecretStore {
  readonly backend: "keyring" | "file";
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}

export const SECRET_SERVICE = "wv";

export function keyringStore(service = SECRET_SERVICE): SecretStore {
  return {
    backend: "keyring",
    get: (name) => Bun.secrets.get({ service, name }),
    set: (name, value) => Bun.secrets.set({ service, name, value }),
    delete: (name) => Bun.secrets.delete({ service, name }),
  };
}

const SecretsFile = v.record(v.string(), v.string());

export function fileStore(file: string): SecretStore {
  const read = async (): Promise<Record<string, string>> => {
    const f = Bun.file(file);
    if (!(await f.exists())) return {};
    return v.parse(SecretsFile, await f.json());
  };
  const write = async (data: Record<string, string>) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    // writeFile only applies the mode on creation; enforce it in case a stale tmp file existed.
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  };
  return {
    backend: "file",
    get: async (name) => (await read())[name] ?? null,
    set: async (name, value) => write({ ...(await read()), [name]: value }),
    delete: async (name) => {
      const data = await read();
      if (!Object.hasOwn(data, name)) return false;
      delete data[name];
      await write(data);
      return true;
    },
  };
}

/** Pick the keyring when it answers a probe read, else the file store (with a warning). */
export async function openSecrets(opts: {
  file: string;
  log: Logger;
  keyring?: SecretStore;
}): Promise<SecretStore> {
  const keyring = opts.keyring ?? keyringStore();
  try {
    await keyring.get("__probe__");
    return keyring;
  } catch (e) {
    opts.log.warn("OS keyring unavailable; storing secrets in a 0600 file", {
      file: opts.file,
      error: (e as Error).message,
    });
    return fileStore(opts.file);
  }
}
