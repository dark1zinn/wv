import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "../../../src/ipc/client.ts";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";

const WV = resolve(import.meta.dir, "../../../src/bin/wv.ts");

let home: string;
let file: string;
let fake: FakeDaemon | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wv-cli-ui-"));
  mkdirSync(join(home, "run"), { mode: 0o700 });
  file = join(home, "config", "wv", "config.toml");
});
afterEach(() => {
  fake?.close();
  fake = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** Run `wv` against the fake daemon when there is one; async, because it answers from this process. */
async function wv(...args: string[]) {
  const p = Bun.spawn([process.execPath, WV, ...(fake ? ["--socket", fake.socket] : []), ...args], {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_RUNTIME_DIR: join(home, "run"),
      NO_COLOR: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { text: out + err, code };
}

test("without a daemon it sets what wv opens in", async () => {
  expect(await wv("ui", "zen")).toEqual({
    text: "wv opens in the Zen layout from now on\n",
    code: 0,
  });
  expect(readFileSync(file, "utf8")).toContain('mode = "zen"');
});

test("an open TUI switches, and nothing is saved", async () => {
  fake = await startFakeDaemon();
  const tui = await connect({ socket: fake.socket, client: "tui" });
  const seen: unknown[] = [];
  await tui.subscribe(["ui.mode"], (topic, params) => void seen.push([topic, params]));
  expect((await wv("ui", "zen")).text).toBe("switched to the Zen layout\n");
  expect(seen).toEqual([["ui.mode", { mode: "zen" }]]);
  tui.close();
  while (fake.connections) await Bun.sleep(5);

  // No TUI any more: the daemon saves it.
  expect((await wv("ui", "classic")).text).toBe("wv opens in the Classic layout from now on\n");
  expect(fake.calls.at(-1)).toEqual({
    method: "config.set",
    params: { key: "ui.mode", value: "classic" },
  });
  expect(existsSync(file)).toBe(false);
});

test("anything else is a usage error", async () => {
  const r = await wv("ui", "cinema");
  expect(r.code).toBe(2);
  expect(r.text).toContain('unknown layout "cinema"; expected classic or zen');
});
