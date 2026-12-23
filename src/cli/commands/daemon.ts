import { defineCommand } from "citty";
import { open, stat } from "node:fs/promises";
import { selfArgv } from "../../core/self.ts";
import { waitSocketGone } from "../../ipc/autostart.ts";
import type { CliContext } from "../context.ts";
import { connectIfRunning, withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import type { Out, Style } from "../output.ts";
import {
  installService,
  LAUNCHD_LABEL,
  type ServiceDeps,
  type ServiceResult,
  spawnRunner,
  uninstallService,
} from "../service.ts";

/**
 * `wv daemon start|stop|restart|status|logs [-f]|install-service [--uninstall]`. Plain `wv daemon` runs the daemon
 * (see cli/index.ts).
 */

const LEVEL_STYLE: Record<string, Style> = {
  debug: "dim",
  info: "blue",
  warn: "yellow",
  error: "red",
};

export function formatLogLine(line: string, out: Out): string {
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return line;
  }
  if (typeof rec !== "object" || rec === null || !("msg" in rec)) return line;
  const { t, level, msg, ...fields } = rec as Record<string, unknown>;
  const time = typeof t === "string" ? t.slice(11, 19) : "";
  const lvl = typeof level === "string" ? level : "info";
  const extra = Object.entries(fields)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return `${out.style("dim", time)} ${out.style(LEVEL_STYLE[lvl] ?? "white", lvl.padEnd(5))} ${String(msg)}${extra ? ` ${out.style("dim", extra)}` : ""}`;
}

async function stopDaemon(ctx: CliContext): Promise<boolean> {
  const client = await connectIfRunning(ctx);
  if (!client) return false;
  try {
    await client.call("system.shutdown", {});
  } finally {
    client.close();
  }
  if (!(await waitSocketGone(ctx.globals.socket ?? ctx.paths.socket, 5000))) {
    throw new CliError(`the daemon (pid ${client.hello.pid}) didn't exit within 5 s`);
  }
  return true;
}

async function startDaemon(ctx: CliContext) {
  await withDaemon(ctx, async (c) => {
    if (ctx.out.json)
      ctx.out.data({ running: true, pid: c.hello.pid, version: c.hello.daemonVersion });
    else ctx.out.info(`daemon running (pid ${c.hello.pid}, v${c.hello.daemonVersion})`);
  });
}

async function printLogs(ctx: CliContext, follow: boolean) {
  const file = ctx.paths.logFile;
  let offset = 0;
  let rest = "";
  const emit = (text: string) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) if (l) ctx.out.print(ctx.out.json ? l : formatLogLine(l, ctx.out));
  };
  const readNew = async () => {
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return;
    }
    if (size < offset) offset = 0; // Rotated.
    if (size === offset) return;
    const fh = await open(file, "r");
    try {
      const buf = Buffer.alloc(size - offset);
      await fh.read(buf, 0, buf.length, offset);
      offset = size;
      emit(buf.toString("utf8"));
    } finally {
      await fh.close();
    }
  };
  if (!follow && !(await Bun.file(file).exists()))
    throw new CliError(`no log yet (${file})`, Exit.notFound);
  await readNew();
  if (!follow) return;
  for (;;) {
    await Bun.sleep(250);
    await readNew();
  }
}

async function serviceCommand(ctx: CliContext, uninstall: boolean) {
  const deps: ServiceDeps = {
    platform: process.platform,
    home: ctx.paths.home,
    env: ctx.env,
    uid: process.getuid?.() ?? 0,
    self: selfArgv(),
    stderrLog: `${ctx.paths.stateDir}/wvd.stderr.log`,
    run: spawnRunner,
    stopDaemon: () => stopDaemon(ctx),
  };
  const result: ServiceResult | null = uninstall
    ? await uninstallService(deps)
    : await installService(deps);
  if (ctx.out.json) {
    ctx.out.data({ installed: !uninstall && result !== null, service: result });
    return;
  }
  if (!result) {
    ctx.out.info("no wv service is installed");
    return;
  }
  const how =
    result.manager === "systemd"
      ? "systemctl --user status wv"
      : `launchctl print gui/${deps.uid}/${LAUNCHD_LABEL}`;
  if (uninstall) {
    ctx.out.info(
      result.packaged
        ? `disabled ${result.file}; the daemon no longer starts at login`
        : `removed ${result.file}; the daemon no longer starts at login`,
    );
    return;
  }
  ctx.out.info(
    `${result.packaged ? "enabled" : "installed"} ${result.file}; the daemon now starts at login (${how})`,
  );
  if (result.handedOver) ctx.out.info("the running daemon was restarted under the service");
}

export default (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "daemon",
      description: "Run or control the background daemon (no subcommand: run it)",
    },
    // Read in src/cli/index.ts, which runs the daemon.
    args: { foreground: { type: "boolean", description: "Run the daemon in this terminal" } },
    subCommands: {
      start: defineCommand({
        meta: { name: "start", description: "Start the daemon if it isn't running" },
        run: () => startDaemon(ctx),
      }),
      stop: defineCommand({
        meta: { name: "stop", description: "Stop the daemon (saves the queue and position)" },
        async run() {
          const stopped = await stopDaemon(ctx);
          if (ctx.out.json) ctx.out.data({ stopped });
          else ctx.out.info(stopped ? "daemon stopped" : "daemon isn't running");
        },
      }),
      restart: defineCommand({
        meta: { name: "restart", description: "Stop and start the daemon" },
        async run() {
          await stopDaemon(ctx);
          await startDaemon(ctx);
        },
      }),
      status: defineCommand({
        meta: { name: "status", description: "Is the daemon running? (exit 6 when not)" },
        async run() {
          const client = await connectIfRunning(ctx);
          if (!client) {
            if (ctx.out.json) ctx.out.data({ running: false });
            else ctx.out.print("not running");
            process.exitCode = Exit.daemonUnavailable;
            return;
          }
          client.close();
          const h = client.hello;
          if (ctx.out.json)
            ctx.out.data({
              running: true,
              pid: h.pid,
              version: h.daemonVersion,
              protocol: h.protocol,
              socket: ctx.globals.socket ?? ctx.paths.socket,
            });
          else ctx.out.print(`running (pid ${h.pid}, v${h.daemonVersion}, protocol ${h.protocol})`);
        },
      }),
      logs: defineCommand({
        meta: { name: "logs", description: "Print the daemon log" },
        args: { follow: { type: "boolean", alias: "f", description: "keep printing new lines" } },
        run: ({ args }) => printLogs(ctx, !!args.follow),
      }),
      "install-service": defineCommand({
        meta: {
          name: "install-service",
          description: "Start the daemon at login with systemd (Linux) or launchd (macOS)",
        },
        args: {
          uninstall: { type: "boolean", description: "stop it and remove the service again" },
        },
        run: ({ args }) => serviceCommand(ctx, !!args.uninstall),
      }),
    },
  });
