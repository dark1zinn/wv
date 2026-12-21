/** Running as a `bun build --compile` executable: modules live under the virtual `/$bunfs/` root. */
export function isCompiled(): boolean {
  return Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");
}

/** argv prefix that re-runs this wv: the executable itself when compiled, `bun <entry>` from source. */
export function selfArgv(): string[] {
  return isCompiled() ? [process.execPath] : [process.execPath, Bun.main];
}
