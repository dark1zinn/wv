import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { MpvEngine } from "../../../src/daemon/engine/mpv.ts";

const mpv = Bun.which("mpv");

test.skipIf(!mpv)(
  "start() makes an mpv left over on the socket exit before launching its own",
  async () => {
    const socketPath = join(mkdtempSync(join(tmpdir(), "wv-orphan-")), "mpv.sock");
    // Stand-in for the mpv of a daemon that crashed: same socket path, nobody owns it.
    const orphan = Bun.spawn(
      [mpv!, "--idle=yes", "--no-config", "--ao=null", `--input-ipc-server=${socketPath}`],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    // Wait for the orphan's socket by polling (real process startup).
    for (let i = 0; i < 150 && !(await Bun.file(socketPath).exists()); i++) await Bun.sleep(20);

    const engine = new MpvEngine({
      mpvPath: mpv!,
      socketPath,
      log: nullLogger,
      normalize: "off",
      gapless: true,
      eq: { preset: "flat", custom: [] },
      extraArgs: ["--ao=null"],
    });
    try {
      await engine.start();
      expect(await orphan.exited).toBeDefined();
      expect(engine.pid).not.toBe(orphan.pid);
      expect(engine.state().idle).toBe(true);
    } finally {
      await engine.stop();
      orphan.kill("SIGKILL");
    }
  },
  10_000,
);
