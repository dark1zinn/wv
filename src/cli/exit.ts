/** Process exit codes (PLAN §16). Scripts depend on these; never renumber. */
export const Exit = {
  ok: 0,
  error: 1,
  usage: 2,
  notFound: 3,
  ambiguous: 4,
  authRequired: 5,
  daemonUnavailable: 6,
  dependencyMissing: 7,
  provider: 8,
} as const;

export type ExitCode = (typeof Exit)[keyof typeof Exit];

export class CliError extends Error {
  constructor(
    message: string,
    readonly exit: ExitCode = Exit.error,
    /** Extra machine-readable detail printed with --json (e.g. ambiguous choices). */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CliError";
  }
}
