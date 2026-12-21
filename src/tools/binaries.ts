import { existsSync } from "node:fs";
import { join } from "node:path";

/** Detection of external binaries (PLAN §9.3): managed ones in `<data>/bin` win over PATH. */

export type ToolName =
  "mpv" | "ffmpeg" | "ffprobe" | "yt-dlp" | "node" | "qjs" | "librespot" | "deno";

/** Tools wv may install into `<data>/bin` itself. */
export const MANAGED_TOOLS: readonly ToolName[] = ["yt-dlp", "qjs"];

export interface ToolInfo {
  name: ToolName;
  path: string | null;
  version: string | null;
  managed: boolean;
  /** Set when the binary exists but couldn't be run or its version couldn't be read. */
  error?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ToolEnv {
  binDir: string;
  which(name: string): string | null;
  exists(path: string): boolean;
  exec(argv: string[]): Promise<ExecResult>;
}

interface Probe {
  args: string[];
  version: RegExp;
}

const PROBES: Record<ToolName, Probe> = {
  mpv: { args: ["--version"], version: /^mpv\s+v?(\S+)/m },
  ffmpeg: { args: ["-version"], version: /^ffmpeg version\s+n?(\S+)/m },
  ffprobe: { args: ["-version"], version: /^ffprobe version\s+n?(\S+)/m },
  "yt-dlp": { args: ["--version"], version: /^(\d{4}\.\d{2}\.\d{2}(?:\.\d+)?)/m },
  node: { args: ["--version"], version: /^v(\d+\.\d+\.\d+)/m },
  qjs: { args: ["--help"], version: /QuickJS(?:-ng)?\s+version\s+(\S+)/i },
  librespot: { args: ["--version"], version: /^librespot\s+v?(\S+)/m },
  deno: { args: ["--version"], version: /^deno\s+(\S+)/m },
};

/** A cold Python start (yt-dlp) on a busy machine can take several seconds; a timeout reads as "doesn't run". */
const EXEC_TIMEOUT_MS = 15_000;

export async function execCapture(argv: string[]): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: EXEC_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export function systemToolEnv(binDir: string): ToolEnv {
  return { binDir, which: (n) => Bun.which(n), exists: existsSync, exec: execCapture };
}

/** Locate a tool (managed copy first for managed tools) and read its version. */
export async function detectTool(name: ToolName, env: ToolEnv): Promise<ToolInfo> {
  const managedPath = join(env.binDir, name);
  if (MANAGED_TOOLS.includes(name) && env.exists(managedPath)) {
    const info = await probe(name, managedPath, true, env);
    // A managed copy that doesn't run (e.g. a glibc build on a system without it) must not hide a working one.
    if (!info.error) return info;
    const system = env.which(name);
    if (system && system !== managedPath) {
      const fallback = await probe(name, system, false, env);
      if (!fallback.error) return fallback;
    }
    return info;
  }
  const path = env.which(name);
  if (!path) return { name, path: null, version: null, managed: false };
  return probe(name, path, false, env);
}

async function probe(
  name: ToolName,
  path: string,
  managed: boolean,
  env: ToolEnv,
): Promise<ToolInfo> {
  const { args, version: versionRe } = PROBES[name];
  try {
    const r = await env.exec([path, ...args]);
    const version = versionRe.exec(`${r.stdout}\n${r.stderr}`)?.[1] ?? null;
    return version
      ? { name, path, version, managed }
      : { name, path, version: null, managed, error: `couldn't read version (exit ${r.code})` };
  } catch (e) {
    return { name, path, version: null, managed, error: (e as Error).message };
  }
}

/**
 * Compare dotted numeric versions (`24.1.0` vs `22`, `2026.12.12` vs `2025.11.12`).
 * Non-numeric suffixes (`-rc1`, `+git`) are ignored. Returns <0, 0, >0.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isNaN(pa[i] ?? 0) ? 0 : (pa[i] ?? 0);
    const y = Number.isNaN(pb[i] ?? 0) ? 0 : (pb[i] ?? 0);
    if (x !== y) return x - y;
  }
  return 0;
}
