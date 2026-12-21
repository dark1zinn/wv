/**
 * Fake yt-dlp for `importBrowserCookies` tests, run as a real process. Handles `--cookies-from-browser SPEC
 * --cookies JAR`: the plain spec "decrypts" only some cookies (and says so), a `+gnomekeyring` spec all of them.
 * `FAKE_YTDLP_MODE`: `ok` (default), `logged-out` (required cookies absent, nothing encrypted), `missing-profile`.
 * `FAKE_YTDLP_LOG` gets one JSON line per run: the spec and the modes of the jar and its dir.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const spec = arg("--cookies-from-browser") ?? "";
const jar = arg("--cookies");
if (!jar) throw new Error("fake yt-dlp: no --cookies");
const mode = process.env.FAKE_YTDLP_MODE ?? "ok";
const logFile = process.env.FAKE_YTDLP_LOG;
if (logFile)
  appendFileSync(
    logFile,
    `${JSON.stringify({
      spec,
      jarMode: statSync(jar).mode & 0o777,
      dirMode: statSync(dirname(jar)).mode & 0o777,
      argv: process.argv.slice(2),
    })}\n`,
  );

if (!readFileSync(jar, "utf8").startsWith("# Netscape HTTP Cookie File")) {
  console.error(`ERROR: '${jar}' does not look like a Netscape format cookies file`);
  process.exit(1);
}
if (mode === "missing-profile") {
  console.error('ERROR: could not find chromium cookies database in "/nowhere"');
  process.exit(1);
}

const line = (domain: string, name: string, httpOnly = false) =>
  `${httpOnly ? "#HttpOnly_" : ""}${domain}\tTRUE\t/\tTRUE\t1900000000\t${name}\tfake-${name}`;
const plain = [line(".youtube.com", "PREF"), line(".google.com", "NID", true)];
const encrypted = ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"].map((n) =>
  line(".youtube.com", n, n === "HSID"),
);
const full = mode === "ok" && spec.includes("+gnomekeyring");
writeFileSync(
  jar,
  ["# Netscape HTTP Cookie File", "", ...plain, ...(full ? encrypted : [])].join("\n") + "\n",
);
console.error(`Extracting cookies from ${spec.split(/[+:]/)[0]}`);
if (mode === "ok" && !full) {
  console.error("WARNING: cannot decrypt v11 cookies: no key found");
  console.error(`Extracted ${plain.length} cookies (${encrypted.length} could not be decrypted)`);
} else {
  console.error(`Extracted ${plain.length + (full ? encrypted.length : 0)} cookies`);
}
