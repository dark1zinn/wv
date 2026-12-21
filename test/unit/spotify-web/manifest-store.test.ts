import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, type Logger } from "../../../src/core/log.ts";
import type { FetchLike } from "../../../src/core/net/http.ts";
import {
  parseManifest,
  type SpotifyManifest,
} from "../../../src/providers/spotify-web/manifest.ts";
import {
  bundledManifest,
  isNewer,
  ManifestUpdateError,
  openManifestStore,
  RELEASE_PUBLIC_KEY,
  updateManifest,
} from "../../../src/providers/spotify-web/manifest-store.ts";

// spotify-web-manifest.json (updated 2027-01-15, totp v70) is signed with the throwaway test key.
const fixtures = join(import.meta.dir, "../../fixtures/minisign");
const signedBody = readFileSync(join(fixtures, "spotify-web-manifest.json"));
const signature = readFileSync(join(fixtures, "spotify-web-manifest.json.minisig"), "utf8");
const testKey = readFileSync(join(fixtures, "test.pub"), "utf8");
const remote = parseManifest(JSON.parse(signedBody.toString("utf8")));
const URL_ = "https://example.test/spotify-web-manifest.json";

const manifest = (updated: string, v: number): SpotifyManifest => ({
  ...remote,
  updated,
  totp: [{ v, s: "GEZDGNBV" }],
});
const bundled = manifest("2026-12-20", 61);

function memLogger(): { log: Logger; warnings: () => unknown[] } {
  const lines: string[] = [];
  const log = createLogger({ level: "warn", sinks: [{ write: (l) => lines.push(l) }] });
  return { log, warnings: () => lines.map((l) => JSON.parse(l).msg) };
}

const tmp = () => mkdtempSync(join(tmpdir(), "wv-manifests-"));
const writeCached = (dir: string, m: unknown) =>
  writeFileSync(join(dir, "spotify-web.json"), typeof m === "string" ? m : JSON.stringify(m));

function fakeFetch(routes: Record<string, Response | (() => Response)>): FetchLike & {
  calls: string[];
} {
  const calls: string[] = [];
  const fn = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const r = routes[url];
    return r === undefined
      ? new Response("not found", { status: 404 })
      : typeof r === "function"
        ? r()
        : r;
  };
  return Object.assign(fn, { calls });
}

const released = (body: Uint8Array | string = signedBody, sig: string | null = signature) =>
  fakeFetch({
    [URL_]: () => new Response(body),
    ...(sig === null ? {} : { [`${URL_}.minisig`]: () => new Response(sig) }),
  });

describe("isNewer", () => {
  test("later updated wins; a tie goes to the higher newest totp version", () => {
    expect(isNewer(manifest("2027-01-01", 1), manifest("2026-12-31", 99))).toBe(true);
    expect(isNewer(manifest("2026-12-31", 99), manifest("2027-01-01", 1))).toBe(false);
    expect(isNewer(manifest("2027-01-01", 62), manifest("2027-01-01", 61))).toBe(true);
    expect(isNewer(manifest("2027-01-01", 61), manifest("2027-01-01", 61))).toBe(false);
  });
});

describe("openManifestStore", () => {
  test("the shipped manifest parses and is the default", () => {
    const { log } = memLogger();
    expect(openManifestStore({ cacheDir: tmp(), log }).current()).toEqual(bundledManifest());
  });

  test("uses the bundled manifest when nothing is cached", () => {
    const { log, warnings } = memLogger();
    expect(openManifestStore({ cacheDir: tmp(), log, bundled }).current()).toBe(bundled);
    expect(warnings()).toEqual([]);
  });

  test("a newer cached manifest wins", () => {
    const dir = tmp();
    const newer = manifest("2027-01-02", 62);
    writeCached(dir, newer);
    const { log } = memLogger();
    expect(openManifestStore({ cacheDir: dir, log, bundled }).current()).toEqual(newer);
  });

  test("an older cached manifest is ignored with a warning", () => {
    const dir = tmp();
    writeCached(dir, manifest("2026-11-01", 70));
    const { log, warnings } = memLogger();
    expect(openManifestStore({ cacheDir: dir, log, bundled }).current()).toBe(bundled);
    expect(warnings()).toEqual([
      "ignoring a cached spotify-web manifest older than the bundled one",
    ]);
  });

  test("an invalid cached manifest is ignored with a warning", () => {
    for (const bad of ["{not json", JSON.stringify({ ...manifest("2027-01-02", 62), ops: {} })]) {
      const dir = tmp();
      writeCached(dir, bad);
      const { log, warnings } = memLogger();
      expect(openManifestStore({ cacheDir: dir, log, bundled }).current()).toBe(bundled);
      expect(warnings()).toEqual(["ignoring an invalid cached spotify-web manifest"]);
    }
  });

  test("reload returns a newer cache once, null when nothing changed", async () => {
    const dir = tmp();
    const { log } = memLogger();
    const store = openManifestStore({ cacheDir: dir, log, bundled });
    expect(await store.reload()).toBeNull();

    const newer = manifest("2027-01-02", 62);
    writeCached(dir, newer);
    expect(await store.reload()).toEqual(newer);
    expect(store.current()).toEqual(newer);
    expect(await store.reload()).toBeNull();
  });
});

describe("updateManifest", () => {
  const run = (fetch: FetchLike, cacheDir: string, extra: { allowUnsigned?: boolean } = {}) =>
    updateManifest({
      url: URL_,
      allowUnsigned: extra.allowUnsigned ?? false,
      cacheDir,
      fetch,
      publicKey: testKey,
      bundled,
      log: memLogger().log,
    });

  test("a validly signed newer manifest is cached 0600", async () => {
    const dir = join(tmp(), "manifests");
    const fetch = released();
    const r = await run(fetch, dir);
    expect(r).toEqual({ updated: true, manifest: remote, source: URL_ });
    expect(fetch.calls).toEqual([URL_, `${URL_}.minisig`]);
    const path = join(dir, "spotify-web.json");
    expect(readFileSync(path)).toEqual(signedBody);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(openManifestStore({ cacheDir: dir, log: memLogger().log, bundled }).current()).toEqual(
      remote,
    );
  });

  test("a bad signature is rejected and nothing is written", async () => {
    const dir = tmp();
    const tampered = signedBody.toString("utf8").replace("2027-01-15", "2027-01-16");
    await expect(run(released(tampered), dir)).rejects.toMatchObject({
      kind: "signature",
      message: expect.stringContaining("signature verification failed"),
    });
    expect(existsSync(join(dir, "spotify-web.json"))).toBe(false);
  });

  test("the release key doesn't accept the test key's signature", async () => {
    const dir = tmp();
    const err = await updateManifest({
      url: URL_,
      allowUnsigned: false,
      cacheDir: dir,
      fetch: released(),
      log: memLogger().log,
      bundled,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManifestUpdateError);
    expect(err).toMatchObject({ kind: "signature" });
    expect(RELEASE_PUBLIC_KEY).not.toBe(testKey.trim().split("\n")[1]);
  });

  test("an unsigned manifest is accepted only with allowUnsigned", async () => {
    const dir = tmp();
    await expect(run(released(signedBody, null), dir)).rejects.toMatchObject({
      kind: "signature",
      message: expect.stringContaining("allow_unsigned_manifest"),
    });
    expect(existsSync(join(dir, "spotify-web.json"))).toBe(false);

    const fetch = released(signedBody, null);
    const r = await run(fetch, dir, { allowUnsigned: true });
    expect(r.updated).toBe(true);
    expect(fetch.calls).toEqual([URL_]);
  });

  test("a 404 reports that no manifest is published", async () => {
    await expect(run(fakeFetch({}), tmp())).rejects.toMatchObject({
      kind: "missing",
      message: expect.stringContaining("no published spotify-web manifest"),
    });
  });

  test("HTTP errors and unreachable hosts are network failures", async () => {
    await expect(
      run(fakeFetch({ [URL_]: () => new Response("", { status: 502 }) }), tmp()),
    ).rejects.toMatchObject({ kind: "network", message: expect.stringContaining("HTTP 502") });
    const offline: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(run(offline, tmp())).rejects.toMatchObject({ kind: "network" });
  });

  test("an invalid manifest is rejected", async () => {
    await expect(run(released("{}", null), tmp(), { allowUnsigned: true })).rejects.toMatchObject({
      kind: "invalid",
    });
  });

  test("a manifest that isn't newer is not written", async () => {
    const dir = tmp();
    const cached = manifest("2027-02-01", 80);
    writeCached(dir, cached);
    const before = readFileSync(join(dir, "spotify-web.json"));
    const r = await run(released(), dir);
    expect(r).toEqual({ updated: false, manifest: cached, source: URL_ });
    expect(readFileSync(join(dir, "spotify-web.json"))).toEqual(before);
  });
});
