import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliError } from "../../../src/cli/exit.ts";
import {
  installService,
  launchdPlist,
  type RunResult,
  type ServiceDeps,
  systemdUnit,
  uninstallService,
  userPlistPath,
  userUnitPath,
} from "../../../src/cli/service.ts";

const ROOT = resolve(import.meta.dir, "../../..");
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "wv-service-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Records systemctl/launchctl calls and daemon stops in order; `reply` scripts the answers. */
function fakeDeps(
  platform: NodeJS.Platform,
  reply: (argv: string[]) => Partial<RunResult> = () => ({}),
): { deps: ServiceDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: ServiceDeps = {
    platform,
    home,
    env: { PATH: "/nix/profile/bin:/usr/bin", XDG_CONFIG_HOME: join(home, "cfg") },
    uid: 1000,
    self: ["/opt/wv/bin/wv"],
    stderrLog: join(home, "wvd.stderr.log"),
    run: async (argv) => {
      calls.push(argv.join(" "));
      return { code: 0, stdout: "", stderr: "", ...reply(argv) };
    },
    stopDaemon: async () => {
      calls.push("stop daemon");
      return true;
    },
  };
  return { deps, calls };
}

test("the packaged unit and agent are what install-service would write for a system-wide wv", () => {
  expect(readFileSync(join(ROOT, "packaging/systemd/wv.service"), "utf8")).toBe(
    systemdUnit({ self: ["/usr/bin/wv"] }),
  );
  expect(readFileSync(join(ROOT, "packaging/launchd/dev.wv.daemon.plist"), "utf8")).toBe(
    launchdPlist({ self: ["/usr/local/bin/wv"] }),
  );
});

test("unit lines survive paths with spaces, percent and dollar signs", () => {
  const unit = systemdUnit({
    self: ["/home/u b/w$v", "/src/50%/wv.ts", "$HOME"],
    path: '/a b:/c%d:/q"',
  });
  // systemd expands `%` everywhere and `$` in arguments, but never `$` in the executable path.
  expect(unit).toContain('ExecStart="/home/u b/w$v" /src/50%%/wv.ts $$HOME daemon\n');
  expect(unit).toContain('Environment="PATH=/a b:/c%%d:/q\\""\n');
  expect(launchdPlist({ self: ["/a&b/<wv>"] })).toContain("<string>/a&amp;b/&lt;wv&gt;</string>");
});

test("Linux: writes the user unit with PATH, then hands over from the running daemon", async () => {
  const { deps, calls } = fakeDeps("linux");
  const r = await installService(deps);
  const file = join(home, "cfg", "systemd", "user", "wv.service");
  expect(r).toEqual({ manager: "systemd", file, packaged: false, handedOver: true });
  const unit = readFileSync(file, "utf8");
  expect(unit).toContain("ExecStart=/opt/wv/bin/wv daemon\n");
  expect(unit).toContain('Environment="PATH=/nix/profile/bin:/usr/bin"\n');
  expect(unit).toContain("Restart=on-failure\n");
  // The old daemon stops only once systemd knows the unit, right before the service starts.
  expect(calls).toEqual([
    "systemctl --user daemon-reload",
    "systemctl --user show --property=FragmentPath --value wv.service",
    "systemctl --user daemon-reload",
    "stop daemon",
    "systemctl --user enable --now wv.service",
  ]);
});

test("Linux: a packaged unit is enabled, not copied", async () => {
  const packaged = "/usr/lib/systemd/user/wv.service";
  const { deps, calls } = fakeDeps("linux", (argv) =>
    argv.includes("show") ? { stdout: `${packaged}\n` } : {},
  );
  const r = await installService(deps);
  expect(r).toMatchObject({ file: packaged, packaged: true });
  expect(existsSync(userUnitPath(deps))).toBe(false);
  expect(calls.at(-1)).toBe("systemctl --user enable --now wv.service");
});

test("Linux: a failing systemctl is reported and leaves the running daemon alone", async () => {
  const { deps, calls } = fakeDeps("linux", () => ({
    code: 1,
    stderr: "Failed to connect to bus: No medium found\n",
  }));
  const err = await installService(deps).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CliError);
  expect((err as Error).message).toContain("Failed to connect to bus");
  expect(calls).not.toContain("stop daemon");
});

test("Linux: uninstall disables, removes wv's own unit and reloads; nothing installed is null", async () => {
  const { deps, calls } = fakeDeps("linux");
  expect(await uninstallService(deps)).toBeNull();

  const file = userUnitPath(deps);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, systemdUnit({ self: ["/opt/wv/bin/wv"] }));
  calls.length = 0;
  expect(await uninstallService(deps)).toMatchObject({ file, packaged: false });
  expect(existsSync(file)).toBe(false);
  expect(calls).toEqual([
    "systemctl --user disable --now wv.service",
    "systemctl --user daemon-reload",
  ]);
});

test("macOS: writes the agent and loads it after enabling, whether or not an old one was loaded", async () => {
  const { deps, calls } = fakeDeps("darwin", (argv) =>
    argv[1] === "bootout" ? { code: 3, stderr: "Boot-out failed: 3: No such process" } : {},
  );
  const r = await installService(deps);
  const file = userPlistPath(home);
  expect(r).toEqual({ manager: "launchd", file, packaged: false, handedOver: true });
  const plist = readFileSync(file, "utf8");
  expect(plist).toContain("<string>/opt/wv/bin/wv</string>\n    <string>daemon</string>");
  expect(plist).toContain("<string>/nix/profile/bin:/usr/bin</string>");
  expect(calls).toEqual([
    "launchctl bootout gui/1000/dev.wv.daemon",
    "stop daemon",
    "launchctl enable gui/1000/dev.wv.daemon",
    `launchctl bootstrap gui/1000 ${file}`,
  ]);

  calls.length = 0;
  expect(await uninstallService(deps)).toMatchObject({ file, packaged: false });
  expect(existsSync(file)).toBe(false);
});

test("other platforms are a usage error", async () => {
  const { deps } = fakeDeps("freebsd");
  await expect(installService(deps)).rejects.toThrow("Linux (systemd) and macOS (launchd)");
});
