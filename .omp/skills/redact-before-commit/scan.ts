#!/usr/bin/env bun
/**
 * Pre-commit redaction scan (skill://redact-before-commit).
 *
 *   bun scan.ts [--terms <file>] [--term <value>]... [--allow <file>] -- <files...>
 *   bun scan.ts --staged [--terms <file>] [--allow <file>]     (the git index, as the pre-commit hook runs it)
 *
 * `--allow` lists exact strings that are public on purpose (e.g. the repo URL containing the owner's name); matches
 * inside them are ignored.
 *
 * Scans each file's text (gzip is decompressed), plus every decoded base64/base64url run (≥ 16 chars) and every
 * percent-encoded string, for the given terms (case-insensitive) and for generic credential shapes. Prints
 * `file  kind  match` with matches masked, never the full value. Exit 0 = clean, 1 = hits, 2 = usage error.
 */
import { gunzipSync } from "node:zlib";

const args = process.argv.slice(2);
const terms: string[] = [];
const allowed: string[] = [];
const files: string[] = [];
let staged = false;

/** Non-empty, non-comment lines of a list file; a missing file is an empty list. */
async function listFile(path: string): Promise<string[]> {
  const f = Bun.file(path);
  if (!(await f.exists())) return [];
  return (await f.text())
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--") {
    files.push(...args.slice(i + 1));
    break;
  }
  if (a === "--term") terms.push(args[++i] ?? "");
  else if (a === "--terms") terms.push(...(await listFile(args[++i] ?? "")));
  else if (a === "--allow") allowed.push(...(await listFile(args[++i] ?? "")));
  else if (a === "--staged") staged = true;
  else files.push(a);
}

function git(argv: string[]): Uint8Array {
  const r = Bun.spawnSync(["git", ...argv], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${argv.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout;
}

if (staged) {
  const names = new TextDecoder().decode(
    git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]),
  );
  files.push(...names.split("\0").filter(Boolean));
  if (files.length === 0) process.exit(0);
}
if (files.length === 0) {
  console.error(
    "usage: bun scan.ts [--terms file] [--term value]... [--allow file] (--staged | -- <files...>)",
  );
  process.exit(2);
}
const needles = terms.filter((t) => t.length >= 3).map((t) => t.toLowerCase());
const allowedLower = allowed.map((a) => a.toLowerCase());

const SHAPES: [string, RegExp][] = [
  ["jwt", /eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g],
  ["bearer", /\bBearer\s+[\w.~+/-]{20,}/gi],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  [
    "cookie",
    // Values starting with `fake` are the placeholders tests use.
    /\b(sp_dc|sp_key|SAPISID|__Secure-[13]PSID\w*|SSID|HSID|SID|LOGIN_INFO)\s*[=:]\s*["']?(?!fake)[\w%./+-]{8,}/g,
  ],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["gh-token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g],
  ["slack-token", /\bxox[abpr]-[\w-]{10,}/g],
  // The local part must end in a word character: skips asset names like `create-playlist-@210.png`.
  ["email", /\b[\w.+-]*\w@(?!example\.(com|org|net)\b)[\w-]+\.[A-Za-z][\w.-]*\b/g],
  // `/home/u`, `/home/user`, `/Users/runner`… are the placeholders tests use.
  ["home-path", /\/(home|Users)\/(?!(user|runner|USER|u)\b|\$)[\w.-]+/g],
];

const mask = (s: string) =>
  s.length <= 6 ? "***" : `${s.slice(0, 3)}…${s.slice(-2)} (${s.length})`;

function decodeB64(run: string): string | null {
  try {
    const norm = run.replace(/-/g, "+").replace(/_/g, "/");
    const buf = Buffer.from(norm, "base64");
    if (buf.length < 8) return null;
    // Keep printable bytes; protobuf payloads carry ids as plain ASCII between binary framing.
    return buf.toString("latin1").replace(/[^\x20-\x7e]+/g, " ");
  } catch {
    return null;
  }
}

let hits = 0;
function check(file: string, layer: string, text: string) {
  const lower = text.toLowerCase();
  for (const n of needles) {
    if (lower.includes(n)) {
      hits++;
      console.log(`${file}\t${layer}:term\t${mask(n)}`);
    }
  }
  for (const [kind, re] of SHAPES) {
    for (const m of text.matchAll(re)) {
      hits++;
      console.log(`${file}\t${layer}:${kind}\t${mask(m[0])}`);
    }
  }
}

for (const file of files) {
  let bytes: Uint8Array;
  try {
    // Staged: what the commit will contain, which may differ from the working tree.
    bytes = staged
      ? git(["cat-file", "blob", `:${file}`])
      : new Uint8Array(await Bun.file(file).arrayBuffer());
  } catch {
    continue; // deleted in this commit
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = gunzipSync(bytes);
    } catch {
      console.log(`${file}\tunreadable-gzip\t-`);
    }
  }
  let text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  for (const a of allowedLower)
    text = text.replace(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
  check(file, "text", text);
  for (const run of text.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) ?? []) {
    const decoded = decodeB64(run);
    if (decoded) check(file, "base64", decoded);
  }
  for (const enc of text.match(/(?:%[0-9A-Fa-f]{2}[^\s"'%]*){2,}/g) ?? []) {
    try {
      check(file, "urlenc", decodeURIComponent(enc));
    } catch {
      // not valid percent-encoding
    }
  }
}
console.error(hits === 0 ? "redaction scan: clean" : `redaction scan: ${hits} hit(s)`);
process.exit(hits === 0 ? 0 : 1);
