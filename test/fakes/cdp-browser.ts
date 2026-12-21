/**
 * Fake Chromium for `browserLogin` tests, run as a real process. It writes `DevToolsActivePort` and a cookie DB file
 * into `--user-data-dir`, serves a CDP browser websocket, and answers `Storage.getCookies` with the login cookies
 * from poll `FAKE_CDP_READY_AFTER` on. `FAKE_CDP_MODE`: `ok` (default), `never` (login never completes),
 * `exit-early` (quits after 300 ms, like a user closing the window). `FAKE_CDP_LOG` collects the CDP methods called.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv.find((a) => a.startsWith("--user-data-dir="))?.slice(16);
if (!dir) throw new Error("fake browser: no --user-data-dir");
const mode = process.env.FAKE_CDP_MODE ?? "ok";
const readyAfter = Number(process.env.FAKE_CDP_READY_AFTER ?? "2");
const logFile = process.env.FAKE_CDP_LOG;

const cdpCookie = (name: string, domain: string, expires = -1) => ({
  name,
  value: `fake-${name}`,
  domain,
  path: "/",
  expires,
  size: 10,
  httpOnly: true,
  secure: true,
  session: expires === -1,
});
const before = [cdpCookie("sp_t", ".spotify.com", 1_900_000_000.5)];
const after = [
  ...before,
  cdpCookie("sp_dc", ".spotify.com", 1_900_000_000.25),
  cdpCookie("sp_key", ".spotify.com"),
  cdpCookie("NID", ".google.com", 1_900_000_000),
];

mkdirSync(join(dir, "Default", "Network"), { recursive: true });
writeFileSync(join(dir, "Default", "Network", "Cookies"), "sqlite cookie store");

let polls = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, srv) {
    if (new URL(req.url).pathname === "/devtools/browser/fake" && srv.upgrade(req)) return;
    return new Response("not found", { status: 404 });
  },
  websocket: {
    message(ws, data) {
      const msg = JSON.parse(String(data)) as { id: number; method: string };
      if (logFile) appendFileSync(logFile, `${msg.method}\n`);
      if (msg.method === "Storage.getCookies") {
        polls++;
        const ready = mode === "ok" && polls >= readyAfter;
        ws.send(JSON.stringify({ id: msg.id, result: { cookies: ready ? after : before } }));
      } else if (msg.method === "Browser.close") {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        setTimeout(() => process.exit(0), 20);
      } else {
        ws.send(JSON.stringify({ id: msg.id, error: { code: -32601, message: "unknown method" } }));
      }
    },
  },
});
writeFileSync(join(dir, "DevToolsActivePort"), `${server.port}\n/devtools/browser/fake`);
if (mode === "exit-early") setTimeout(() => process.exit(0), 300);
