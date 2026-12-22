/**
 * The fake librespot program (run through the wrapper `fakeLibrespot` writes). Mirrors librespot 0.8.0's
 * src/main.rs, src/player_event_handler.rs, core/src/session.rs and oauth/src/lib.rs: the same flags, log lines,
 * exit codes, OAuth prompt, credentials file and `--onevent` calls. `scenario.json` next to the wrapper scripts it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeLibrespotScenario } from "./librespot.ts";

const dir = process.env.FAKE_LIBRESPOT_DIR ?? "";
const scenario = JSON.parse(
  readFileSync(join(dir, "scenario.json"), "utf8"),
) as FakeLibrespotScenario;
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);
const version = scenario.version ?? "0.8.0";
const versionString = `librespot ${version} 1a2b3c4 (Built on 2025-11-10, Build ID: aBcDeFgH, Profile: release)`;

if (has("version")) {
  console.log(versionString);
  process.exit(0);
}

const runs = join(dir, "runs.jsonl");
appendFileSync(runs, `${JSON.stringify({ pid: process.pid, args })}\n`);
const run = readFileSync(runs, "utf8").trim().split("\n").length;

function log(level: "INFO" | "WARN" | "ERROR", target: string, msg: string) {
  process.stderr.write(`[${new Date().toISOString()} ${level.padEnd(5)} ${target}] ${msg}\n`);
}

log("INFO", "librespot", versionString);
const systemCache = opt("system-cache");
const credsFile = systemCache ? join(systemCache, "credentials.json") : null;
const cached = credsFile && existsSync(credsFile);

if (!cached && has("disable-discovery") && !has("enable-oauth")) {
  log("ERROR", "librespot", "Credentials are required if discovery and oauth login are disabled.");
  process.exit(1);
}

if (!cached) {
  const port = Number(opt("oauth-port") ?? 5588);
  const redirect = encodeURIComponent(`http://127.0.0.1:${port}/login`);
  const code = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      if (!new URL(req.url).searchParams.get("code")) return new Response("", { status: 400 });
      code.resolve();
      return new Response("Go back to your terminal :)");
    },
  });
  console.log(
    `Browse to: https://accounts.spotify.com/authorize?response_type=code&client_id=65b708073fc0480ea92a077233ca87bd&state=fake&code_challenge=fake&code_challenge_method=S256&redirect_uri=${redirect}&scope=streaming`,
  );
  await code.promise;
  void server.stop();
}

log("INFO", "librespot_core::session", 'Connecting to AP "ap-gew1.spotify.com:4070"');
await Bun.sleep(scenario.connectMs ?? 0);
if (scenario.badCredentials) {
  log(
    "ERROR",
    "librespot",
    "could not initialize spirc: Login failed with reason: Bad credentials",
  );
  process.exit(1);
}
const user = scenario.user ?? "alice";
log("INFO", "librespot_core::session", `Authenticated as '${user}' !`);
if (systemCache) {
  mkdirSync(systemCache, { recursive: true });
  writeFileSync(
    join(systemCache, "credentials.json"),
    JSON.stringify({ username: user, auth_type: 1, auth_data: "ZmFrZS1ibG9i" }),
  );
}
log("INFO", "librespot_core::session", 'Country: "DE"');
if (scenario.account === "free") {
  log("ERROR", "librespot_core::session", 'librespot does not support "free" accounts.');
  log(
    "INFO",
    "librespot_core::session",
    "Please support Spotify and your artists and sign up for a premium account.",
  );
  process.exit(1);
}

if (
  scenario.crashAfterMs !== undefined &&
  run <= (scenario.crashRuns ?? Number.POSITIVE_INFINITY)
) {
  setTimeout(() => {
    process.stderr.write(
      "thread 'main' panicked at core/src/session.rs:512:9:\nconnection reset\n",
    );
    process.exit(101);
  }, scenario.crashAfterMs);
}

/** player_event_handler.rs `run_program`: split on whitespace, run, wait. */
const onevent = opt("onevent");
if (onevent) {
  for (const e of scenario.events ?? []) {
    await Bun.sleep(e.delayMs ?? 0);
    const [program, ...rest] = onevent.split(/\s+/).filter(Boolean);
    try {
      const child = Bun.spawn([program ?? "", ...rest], {
        env: { ...process.env, ...e.env },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const code = await child.exited;
      if (code !== 0)
        log("WARN", "librespot", `On event program ${onevent} returned exit code ${code}`);
    } catch (err) {
      log("WARN", "librespot", `On event program ${onevent} failed to start: ${err}`);
    }
  }
}

setInterval(() => {}, 1 << 30);
