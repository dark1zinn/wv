import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the fake librespot does on its next start (see librespot-bin.ts). */
export interface FakeLibrespotScenario {
  /** `--version` output. Default "0.8.0". */
  version?: string;
  /** Account name it logs in as. Default "alice". */
  user?: string;
  /** A free account logs in, then librespot exits (session.rs `check_catalogue`). */
  account?: "premium" | "free";
  /** Cached credentials Spotify rejects. */
  badCredentials?: boolean;
  /** Delay before logging in. */
  connectMs?: number;
  /** Panic this long after logging in… */
  crashAfterMs?: number;
  /** …in the first N runs only (default every run). */
  crashRuns?: number;
  /** Player events run through `--onevent` after logging in, in order. */
  events?: { delayMs?: number; env: Record<string, string> }[];
}

export interface FakeLibrespot {
  /** The executable to give wv. */
  path: string;
  set(scenario: FakeLibrespotScenario): void;
  /** Every start (not `--version`), in order. */
  runs(): { pid: number; args: string[] }[];
}

const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A `librespot` executable in `dir` running librespot-bin.ts with the current Bun. */
export function fakeLibrespot(dir: string, scenario: FakeLibrespotScenario = {}): FakeLibrespot {
  const path = join(dir, "librespot");
  const program = join(import.meta.dir, "librespot-bin.ts");
  writeFileSync(
    path,
    `#!/bin/sh\nexport FAKE_LIBRESPOT_DIR=${shQuote(dir)}\nexec ${shQuote(process.execPath)} ${shQuote(program)} "$@"\n`,
  );
  chmodSync(path, 0o755);
  const set = (s: FakeLibrespotScenario) =>
    writeFileSync(join(dir, "scenario.json"), JSON.stringify(s));
  set(scenario);
  return {
    path,
    set,
    runs() {
      const file = join(dir, "runs.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; args: string[] });
    },
  };
}
