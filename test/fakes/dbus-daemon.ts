import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** dbus-daemon from PATH or NixOS's system profile; null when absent (tests skip). */
export const dbusDaemonBin =
  Bun.which("dbus-daemon") ?? Bun.which("dbus-daemon", { PATH: "/run/current-system/sw/bin" });
export const busctlBin =
  Bun.which("busctl") ?? Bun.which("busctl", { PATH: "/run/current-system/sw/bin" });

export interface PrivateBus {
  address: string;
  stop(): Promise<void>;
}

/**
 * A private session-type bus listening on `listen` (default: a socket in `dir`). Own config without service
 * directories, so nothing on it can auto-start the user's real services.
 */
export async function startBus(
  dir: string,
  listen = `unix:path=${join(dir, "bus")}`,
): Promise<PrivateBus> {
  const conf = join(dir, "bus.conf");
  writeFileSync(
    conf,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>${listen}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
  );
  const proc = Bun.spawn([dbusDaemonBin!, `--config-file=${conf}`, "--print-address", "--nofork"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("dbus-daemon exited before printing its address");
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return {
    address: out.trim(),
    async stop() {
      proc.kill();
      await proc.exited;
    },
  };
}
