import { closeSync, openSync, readSync, statSync } from "node:fs";

/** Facts about the compiled `wv` that change how its numbers read. */

const PT_INTERP = 3;

/** The ELF program interpreter of `file`, null for non-ELF files (macOS) or static binaries. */
export function elfInterpreter(file: string): string | null {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(64);
    readSync(fd, head, 0, 64, 0);
    // ELF64 little-endian only: every target wv builds for Linux.
    if (head.readUInt32BE(0) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1) return null;
    const phoff = Number(head.readBigUInt64LE(0x20));
    const phentsize = head.readUInt16LE(0x36);
    const phnum = head.readUInt16LE(0x38);
    const ph = Buffer.alloc(phentsize * phnum);
    readSync(fd, ph, 0, ph.length, phoff);
    for (let i = 0; i < phnum; i++) {
      const at = i * phentsize;
      if (ph.readUInt32LE(at) !== PT_INTERP) continue;
      const offset = Number(ph.readBigUInt64LE(at + 8));
      const size = Number(ph.readBigUInt64LE(at + 32));
      const buf = Buffer.alloc(size);
      readSync(fd, buf, 0, size, offset);
      return buf.toString("utf8").replace(/\0+$/, "");
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

export interface BinaryInfo {
  path: string;
  sizeMiB: number;
  /** Built with Nix's Bun: a bigger binary with a /nix/store interpreter, not a release build (docs/adr/0001). */
  nixBun: boolean;
  /** Source files changed after the binary was built (it doesn't measure the current code). */
  staleBy: number;
}

export async function binaryInfo(path: string, srcDir: string): Promise<BinaryInfo> {
  const st = statSync(path);
  let staleBy = 0;
  for await (const f of new Bun.Glob("**/*.{ts,tsx,sql}").scan({ cwd: srcDir, absolute: true }))
    if (statSync(f).mtimeMs > st.mtimeMs) staleBy++;
  return {
    path,
    sizeMiB: st.size / 1024 / 1024,
    nixBun: elfInterpreter(path)?.startsWith("/nix/store/") ?? false,
    staleBy,
  };
}
