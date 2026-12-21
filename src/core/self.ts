/**
 * argv prefix that re-runs this wv: the executable itself when compiled, `bun <entry>` from source.
 * Compiled binaries keep their modules under the virtual `/$bunfs/` root.
 */
export function selfArgv(): string[] {
  return Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/")
    ? [process.execPath]
    : [process.execPath, Bun.main];
}
