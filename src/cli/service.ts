import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CliError, Exit } from "./exit.ts";

/**
 * `wv daemon install-service`: run the daemon under the OS service manager (PLAN §3), a systemd user unit on Linux
 * and a launchd agent on macOS. The files in packaging/ are these renderers' output for a system-wide install.
 */

export const SYSTEMD_UNIT = "wv.service";
export const LAUNCHD_LABEL = "dev.wv.daemon";
/** Where a package puts the launchd agent; Linux packages are found through systemd itself. */
const PACKAGED_PLIST = `/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (argv: string[]) => Promise<RunResult>;

export interface ServiceDeps {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
  uid: number;
  /** argv prefix that runs this wv (`selfArgv()`). */
  self: string[];
  /** Where launchd sends the daemon's stderr (crashes before its own log is open). */
  stderrLog: string;
  /** Runs systemctl/launchctl. */
  run: Runner;
  /** Stops a running daemon gracefully (queue and position saved); false when none ran. */
  stopDaemon: () => Promise<boolean>;
}

export interface ServiceResult {
  manager: "systemd" | "launchd";
  /** The unit or plist in use. */
  file: string;
  /** True when a package installed the file and wv only enabled or disabled it. */
  packaged: boolean;
  /** A daemon that ran outside the service was stopped so the service could take over. */
  handedOver: boolean;
}

export interface UnitOptions {
  self: string[];
  /** PATH for the daemon, so mpv, ffmpeg and yt-dlp from Nix, Homebrew or ~/.local/bin are found. */
  path?: string;
}

/**
 * One systemd command-line word: `%` would be expanded everywhere and `$` in arguments (not in the executable path),
 * whitespace and quotes split words.
 */
function systemdWord(s: string, index: number): string {
  const percent = s.replaceAll("%", "%%");
  const escaped = index === 0 ? percent : percent.replaceAll("$", "$$$$");
  return /[\s"'\\;]/.test(escaped) || escaped === ""
    ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : escaped;
}

export function systemdUnit(opts: UnitOptions): string {
  const env =
    opts.path === undefined
      ? ""
      : `Environment="PATH=${opts.path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"\n`;
  return `# wv daemon as a systemd user service; \`wv daemon install-service\` writes or enables it.
[Unit]
Description=wv music player daemon
Documentation=https://github.com/dark1zinn/wv/blob/main/docs/install/README.md
# A daemon that keeps failing (e.g. another one already holds the socket) gives up after 5 tries.
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=exec
ExecStart=${[...opts.self, "daemon"].map(systemdWord).join(" ")}
${env}# \`wv daemon stop\` exits cleanly and the daemon stays stopped; only crashes restart it.
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
# The daemon needs the session bus (keyring, MPRIS, notifications), the audio server, ~/Music and a JS runtime
# for yt-dlp, so only restrictions that leave those alone.
NoNewPrivileges=yes
LockPersonality=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native

[Install]
WantedBy=default.target
`;
}

function xml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function launchdPlist(opts: UnitOptions & { stderrLog?: string }): string {
  const args = [...opts.self, "daemon"].map((a) => `    <string>${xml(a)}</string>\n`).join("");
  const env =
    opts.path === undefined
      ? ""
      : `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(opts.path)}</string>
  </dict>
`;
  const stderr =
    opts.stderrLog === undefined
      ? ""
      : `  <key>StandardErrorPath</key>
  <string>${xml(opts.stderrLog)}</string>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- wv daemon as a launchd agent; \`wv daemon install-service\` writes or enables it. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}  </array>
${env}  <key>RunAtLoad</key>
  <true/>
  <!-- \`wv daemon stop\` exits cleanly and the daemon stays stopped; only crashes restart it. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <!-- Audio playback: don't let launchd throttle it like a background job. -->
  <key>ProcessType</key>
  <string>Interactive</string>
${stderr}</dict>
</plist>
`;
}

/** systemd reads user units from $XDG_CONFIG_HOME/systemd/user, falling back to ~/.config. */
export function userUnitPath(deps: Pick<ServiceDeps, "home" | "env">): string {
  const base = deps.env.XDG_CONFIG_HOME?.startsWith("/")
    ? deps.env.XDG_CONFIG_HOME
    : join(deps.home, ".config");
  return join(base, "systemd", "user", SYSTEMD_UNIT);
}

export function userPlistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

async function must(deps: ServiceDeps, argv: string[]): Promise<RunResult> {
  const r = await deps.run(argv);
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout).trim();
    throw new CliError(
      `${argv.join(" ")} failed (exit ${r.code})${detail ? `: ${detail}` : ""}`,
      r.code === 127 ? Exit.dependencyMissing : Exit.error,
    );
  }
  return r;
}

const systemctl = (...args: string[]) => ["systemctl", "--user", ...args];

/** The unit file systemd would load (empty when it knows none), after `daemon-reload`. */
async function loadedUnit(deps: ServiceDeps): Promise<string> {
  const r = await must(deps, systemctl("show", "--property=FragmentPath", "--value", SYSTEMD_UNIT));
  return r.stdout.trim();
}

function unsupported(platform: string): never {
  throw new CliError(
    `install-service supports Linux (systemd) and macOS (launchd), not ${platform}`,
    Exit.usage,
  );
}

function writeFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode: 0o644 });
}

/**
 * Writes the user unit (or picks the packaged one), then lets the service manager take over from a daemon that
 * already runs: it stops gracefully first so two daemons never fight over the socket.
 */
export async function installService(deps: ServiceDeps): Promise<ServiceResult> {
  const path = deps.env.PATH;
  if (deps.platform === "linux") {
    const own = userUnitPath(deps);
    await must(deps, systemctl("daemon-reload"));
    const existing = existsSync(own) ? own : await loadedUnit(deps);
    const packaged = existing !== "" && existing !== own;
    if (!packaged) {
      writeFile(own, systemdUnit({ self: deps.self, path }));
      await must(deps, systemctl("daemon-reload"));
    }
    const handedOver = await deps.stopDaemon();
    await must(deps, systemctl("enable", "--now", SYSTEMD_UNIT));
    return { manager: "systemd", file: packaged ? existing : own, packaged, handedOver };
  }
  if (deps.platform === "darwin") {
    const own = userPlistPath(deps.home);
    const packaged = !existsSync(own) && existsSync(PACKAGED_PLIST);
    const file = packaged ? PACKAGED_PLIST : own;
    if (!packaged)
      writeFile(own, launchdPlist({ self: deps.self, path, stderrLog: deps.stderrLog }));
    const domain = `gui/${deps.uid}`;
    // Unload an earlier version of the agent; failing means it wasn't loaded.
    await deps.run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`]);
    const handedOver = await deps.stopDaemon();
    await must(deps, ["launchctl", "enable", `${domain}/${LAUNCHD_LABEL}`]);
    await must(deps, ["launchctl", "bootstrap", domain, file]);
    return { manager: "launchd", file, packaged, handedOver };
  }
  unsupported(deps.platform);
}

/** Stops and disables the service; deletes the file only when wv wrote it. Null when nothing was installed. */
export async function uninstallService(deps: ServiceDeps): Promise<ServiceResult | null> {
  if (deps.platform === "linux") {
    const own = userUnitPath(deps);
    const mine = existsSync(own);
    const file = mine ? own : await loadedUnit(deps);
    if (file === "") return null;
    await must(deps, systemctl("disable", "--now", SYSTEMD_UNIT));
    if (mine) {
      rmSync(own);
      await must(deps, systemctl("daemon-reload"));
    }
    return { manager: "systemd", file, packaged: !mine, handedOver: false };
  }
  if (deps.platform === "darwin") {
    const own = userPlistPath(deps.home);
    const mine = existsSync(own);
    if (!mine && !existsSync(PACKAGED_PLIST)) return null;
    const domain = `gui/${deps.uid}`;
    await deps.run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`]);
    // A packaged agent would load again at the next login unless it is disabled.
    if (mine) rmSync(own);
    else await must(deps, ["launchctl", "disable", `${domain}/${LAUNCHD_LABEL}`]);
    return {
      manager: "launchd",
      file: mine ? own : PACKAGED_PLIST,
      packaged: !mine,
      handedOver: false,
    };
  }
  unsupported(deps.platform);
}

/** Runs a service-manager command; a missing binary reads as exit 127 like in a shell. */
export const spawnRunner: Runner = async (argv) => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch {
    return { code: 127, stdout: "", stderr: `${argv[0]} not found` };
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};
