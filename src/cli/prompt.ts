/** Interactive input for the CLI: hidden secrets (PLAN §6.6 paste login) and line reads. */

export interface PromptIO {
  input: NodeJS.ReadStream;
  output: { write(s: string): unknown };
}

const defaultIO = (): PromptIO => ({ input: process.stdin, output: process.stderr });

/**
 * Read a secret without echoing it. On a TTY the user types or pastes it (Enter ends it, Ctrl-C/Esc cancels →
 * null); otherwise the whole of stdin is read, so `wv login … --method paste < file` works without the value ever
 * being a command-line argument.
 */
export async function readSecret(
  prompt: string,
  io: PromptIO = defaultIO(),
): Promise<string | null> {
  const { input, output } = io;
  if (!input.isTTY) {
    let text = "";
    for await (const chunk of input)
      text += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
    return text.trim() || null;
  }
  output.write(prompt);
  input.setRawMode(true);
  input.resume();
  let value = "";
  try {
    return await new Promise<string | null>((resolve) => {
      const onData = (buf: Buffer) => {
        for (const ch of buf.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            input.off("data", onData);
            return resolve(value);
          }
          if (ch === "\u0003" || ch === "\u001b") {
            input.off("data", onData);
            return resolve(null);
          }
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else if (ch >= " ") value += ch;
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    output.write("\n");
  }
}

/** Ask a `[y/N]` question on a TTY: true only for y/yes; Enter, anything else or EOF is no. */
export async function askYesNo(question: string, io: PromptIO = defaultIO()): Promise<boolean> {
  const { input, output } = io;
  output.write(`${question} [y/N] `);
  const { promise, resolve } = Promise.withResolvers<string>();
  const onData = (chunk: Buffer) => {
    input.off("end", onEnd);
    input.off("data", onData);
    resolve(chunk.toString("utf8"));
  };
  const onEnd = () => {
    input.off("data", onData);
    resolve("");
  };
  input.on("data", onData);
  input.once("end", onEnd);
  input.resume();
  try {
    return /^\s*y(es)?\s*$/i.test(await promise);
  } finally {
    input.pause();
  }
}

/**
 * Lines typed on stdin while something else runs (the OAuth paste-back): calls `onLine` for each non-empty line
 * until the returned stop function is called. No-op when stdin isn't a TTY.
 */
export function watchLines(onLine: (line: string) => void, io: PromptIO = defaultIO()): () => void {
  const { input } = io;
  if (!input.isTTY) return () => {};
  let buf = "";
  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
      nl = buf.indexOf("\n");
    }
  };
  input.on("data", onData);
  input.resume();
  return () => {
    input.off("data", onData);
    input.pause();
  };
}
