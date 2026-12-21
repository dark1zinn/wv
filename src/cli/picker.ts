/**
 * Inline picker for ambiguous queries (PLAN §16): ↑/↓ (or Ctrl-P/Ctrl-N) move, Enter picks, `/` filters, Esc or
 * Ctrl-C cancels. Draws on stderr so stdout stays clean for scripts.
 */

export interface Choice<T> {
  label: string;
  detail?: string;
  value: T;
}

export interface PickerIO {
  input: NodeJS.ReadStream;
  output: { write(s: string): unknown; columns?: number };
}

const VISIBLE = 10;

export function filterChoices<T>(choices: Choice<T>[], filter: string): Choice<T>[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return choices;
  return choices.filter((c) => {
    const hay = `${c.label} ${c.detail ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export async function pick<T>(
  prompt: string,
  choices: Choice<T>[],
  io: PickerIO = { input: process.stdin, output: process.stderr },
): Promise<T | null> {
  const { input, output } = io;
  let cursor = 0;
  let filter = "";
  let filtering = false;
  let drawn = 0;

  const draw = () => {
    const width = Math.max(20, (output.columns ?? 80) - 4);
    const shown = filterChoices(choices, filter);
    cursor = Math.min(cursor, Math.max(0, shown.length - 1));
    const start = Math.max(0, Math.min(cursor - VISIBLE + 1, shown.length - VISIBLE));
    const lines = [
      `${prompt}${filtering || filter ? `  /${filter}${filtering ? "▏" : ""}` : "  (↑/↓ move, Enter pick, / filter, Esc cancel)"}`,
      ...shown.slice(start, start + VISIBLE).map((c, i) => {
        const text = `${c.label}${c.detail ? `  ${c.detail}` : ""}`.slice(0, width);
        return start + i === cursor ? `\x1b[7m> ${text}\x1b[0m` : `  ${text}`;
      }),
    ];
    if (shown.length === 0) lines.push("  (no matches)");
    // Move to the first line we drew last time, clear below, redraw.
    output.write(`${drawn > 0 ? `\x1b[${drawn}F` : ""}\x1b[J${lines.join("\n")}\n`);
    drawn = lines.length;
    return shown;
  };

  const { promise, resolve } = Promise.withResolvers<T | null>();
  let shown = draw();
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  input.resume();

  const finish = (value: T | null) => {
    input.off("data", onData);
    input.setRawMode(wasRaw);
    input.pause();
    output.write(`\x1b[${drawn}F\x1b[J`);
    resolve(value);
  };

  const onData = (buf: Buffer) => {
    const key = buf.toString("utf8");
    if (key === "\x03" || (key === "\x1b" && !filtering)) return finish(null);
    if (key === "\r" || key === "\n") return finish(shown[cursor]?.value ?? null);
    if (key === "\x1b[A" || key === "\x10") cursor = Math.max(0, cursor - 1);
    else if (key === "\x1b[B" || key === "\x0e") cursor = Math.min(shown.length - 1, cursor + 1);
    else if (filtering) {
      if (key === "\x1b") filtering = false;
      else if (key === "\x7f" || key === "\b") filter = filter.slice(0, -1);
      else if (key >= " " && !key.startsWith("\x1b")) filter += key;
    } else if (key === "/") filtering = true;
    else if (key === "k") cursor = Math.max(0, cursor - 1);
    else if (key === "j") cursor = Math.min(shown.length - 1, cursor + 1);
    shown = draw();
  };
  input.on("data", onData);
  return promise;
}
