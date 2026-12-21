import type { ExecResult, ToolEnv } from "../../src/tools/binaries.ts";

/** Fake tool environment: `bins` maps a binary path to the output its version probe prints. */
export function fakeToolEnv(bins: Record<string, string>, binDir = "/data/bin"): ToolEnv {
  return {
    binDir,
    which: (n) =>
      Object.keys(bins).find((p) => !p.startsWith(binDir) && p.endsWith(`/${n}`)) ?? null,
    exists: (p) => Object.hasOwn(bins, p),
    exec: async ([path]): Promise<ExecResult> => {
      const out = bins[path!];
      if (out === undefined) throw new Error(`ENOENT ${path}`);
      return { code: 0, stdout: out, stderr: "" };
    },
  };
}
