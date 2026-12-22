/**
 * Line input and output for `wv --plain` (PLAN §17.5): everything is appended as whole lines, nothing is redrawn and no
 * escape sequence is ever written, so it works on `TERM=dumb`, over a pipe and with a screen reader.
 */

export interface PlainInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  on(event: "end", fn: () => void): unknown;
  off(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  off(event: "end", fn: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface PlainIO {
  input: PlainInput;
  output: { write(s: string): unknown };
}

/** What the user did at the prompt: a line, Ctrl-C (`hadText`: it threw away typed text), or the end of input. */
export type InputEvent =
  { kind: "line"; text: string } | { kind: "cancel"; hadText: boolean } | { kind: "eof" };

/**
 * Drop control characters (ESC among them) from text that reaches the terminal: titles, toasts and errors come from
 * the network and must not move the cursor or change colours. Tabs become spaces; newlines split lines elsewhere.
 */
export function clean(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 9) out += " ";
    else if (c >= 32 && (c < 0x7f || c > 0x9f)) out += ch;
  }
  return out;
}

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const CTRL_U = "\u0015";
const CTRL_W = "\u0017";
const ESC = "\u001b";
const BACKSPACE = "\b \b";

/**
 * On a TTY the terminal is in raw mode and this is the line editor (typing, Backspace, Ctrl-U, Ctrl-W, Enter; no
 * cursor keys, they would need redraws). Keys typed while a command runs are kept and shown with the next prompt.
 * Elsewhere (a pipe, a file) input is read line by line and no prompt is written.
 */
export class LineTerminal {
  readonly tty: boolean;
  readonly #io: PlainIO;
  readonly #decoder = new TextDecoder();
  /** The line being typed (TTY) or the unterminated tail of the input (pipe). */
  #buf = "";
  #prompt = "";
  /** The prompt and `#buf` are the last thing on the screen. */
  #prompting = false;
  #events: (InputEvent & { echoed?: boolean })[] = [];
  #waiter: ((e: InputEvent) => void) | null = null;
  /** Announcements waiting for the user to finish the line they are typing, by key (a newer one replaces it). */
  #held = new Map<string, string>();
  #heldSeq = 0;
  #interrupts = 0;
  #ended = false;
  /** 0: normal; 1: after ESC; 2: inside a CSI/SS3 sequence (a cursor key) that is being skipped. */
  #esc = 0;
  #afterCr = false;

  constructor(io: PlainIO) {
    this.#io = io;
    this.tty = !!io.input.isTTY;
  }

  start(): void {
    if (this.tty) this.#io.input.setRawMode?.(true);
    this.#io.input.on("data", this.#onData);
    this.#io.input.on("end", this.#onEnd);
    this.#io.input.resume();
  }

  close(): void {
    this.#io.input.off("data", this.#onData);
    this.#io.input.off("end", this.#onEnd);
    if (this.tty) this.#io.input.setRawMode?.(false);
    this.#io.input.pause();
    if (this.#prompting) this.#write("\n");
    this.#prompting = false;
  }

  /** Command output: whole lines, written while no prompt is up. */
  say(text: string): void {
    this.#write(lines(text));
  }

  /**
   * Something that happened on its own (a track change, a toast, a lyric line). Idle at the prompt it goes on its own
   * line followed by a fresh prompt. While the user is typing it waits until the line is sent or cleared: there is no
   * way to put a line above the one being typed without cursor movement, and reprinting the half-typed text below an
   * announcement makes a screen reader read the input again mid-word. `key` coalesces: a newer announcement with the
   * same key replaces a waiting one (rapid skips end up as one "now playing").
   */
  announce(text: string, key?: string): void {
    if (this.tty && this.#buf !== "") {
      const k = key ?? `#${this.#heldSeq++}`;
      this.#held.delete(k);
      this.#held.set(k, text);
      return;
    }
    if (this.#prompting) this.#write(`\n${lines(text)}${this.#prompt}`);
    else this.#write(lines(text));
  }

  /** Wait for the next line, Ctrl-C or the end of input; on a TTY `prompt` is shown first. */
  read(prompt: string): Promise<InputEvent> {
    this.#prompt = prompt;
    this.#flushHeld();
    const next = this.#events.shift();
    if (next) {
      // Typed ahead while the last command ran: show it after the prompt it answers.
      if (this.tty && next.kind === "line" && !next.echoed) this.#write(`${prompt}${next.text}\n`);
      return Promise.resolve(next);
    }
    if (this.#ended) return Promise.resolve({ kind: "eof" });
    if (this.tty) {
      this.#write(`${prompt}${this.#buf}`);
      this.#prompting = true;
    }
    const { promise, resolve } = Promise.withResolvers<InputEvent>();
    this.#waiter = resolve;
    return promise;
  }

  #write(s: string): void {
    this.#io.output.write(s);
  }

  #flushHeld(): void {
    if (this.#held.size === 0) return;
    const text = [...this.#held.values()].join("\n");
    this.#held.clear();
    this.#write(lines(text));
  }

  #emit(e: InputEvent & { echoed?: boolean }): void {
    const w = this.#waiter;
    if (w) {
      this.#waiter = null;
      w(e);
    } else this.#events.push(e);
  }

  readonly #onEnd = (): void => {
    if (this.#ended) return;
    this.#ended = true;
    const rest = this.#decoder.decode();
    if (this.tty) {
      this.#buf = "";
    } else {
      this.#buf += rest;
      if (this.#buf !== "") this.#emit({ kind: "line", text: this.#buf });
      this.#buf = "";
    }
    this.#emit({ kind: "eof" });
  };

  readonly #onData = (chunk: Buffer | string): void => {
    if (this.#ended) return;
    const text = typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
    if (this.tty) for (const ch of text) this.#key(ch);
    else this.#pipe(text);
  };

  #pipe(text: string): void {
    this.#buf += text;
    let nl = this.#buf.indexOf("\n");
    while (nl >= 0) {
      const line = this.#buf.slice(0, nl);
      this.#buf = this.#buf.slice(nl + 1);
      this.#emit({ kind: "line", text: line.endsWith("\r") ? line.slice(0, -1) : line });
      nl = this.#buf.indexOf("\n");
    }
  }

  #key(ch: string): void {
    if (this.#esc === 1) {
      this.#esc = ch === "[" || ch === "O" ? 2 : 0;
      return;
    }
    if (this.#esc === 2) {
      const c = ch.codePointAt(0)!;
      if (c >= 0x40 && c <= 0x7e) this.#esc = 0;
      return;
    }
    const afterCr = this.#afterCr;
    this.#afterCr = false;
    if (ch !== CTRL_C) this.#interrupts = 0;
    switch (ch) {
      case "\r":
        this.#afterCr = true;
        return this.#submit();
      case "\n":
        // Enter sends \r in raw mode; a pasted \r\n is one line break.
        if (!afterCr) this.#submit();
        return;
      case CTRL_C:
        return this.#interrupt();
      case CTRL_D:
        if (this.#buf === "") this.#onEnd();
        return;
      case CTRL_U:
        if (this.#buf === "") return;
        this.#buf = "";
        if (this.#prompting) this.#write(`\n${this.#prompt}`);
        this.#flushIdle();
        return;
      case CTRL_W: {
        const kept = this.#buf.replace(/\S*\s*$/, "");
        this.#erase(this.#buf.slice(kept.length));
        this.#buf = kept;
        this.#flushIdle();
        return;
      }
      case "\u007f":
      case "\b": {
        const chars = Array.from(this.#buf);
        const last = chars.pop();
        if (last === undefined) return;
        this.#buf = chars.join("");
        this.#erase(last);
        this.#flushIdle();
        return;
      }
      case ESC:
        this.#esc = 1;
        return;
    }
    if (clean(ch) !== ch || ch === "\t") return;
    this.#buf += ch;
    if (this.#prompting) this.#write(ch);
  }

  /** Backspace over `text` on screen: `\b \b` per cell, the way a dumb terminal erases. */
  #erase(text: string): void {
    if (this.#prompting && text) this.#write(BACKSPACE.repeat(Bun.stringWidth(text)));
  }

  /** The user emptied the line: announcements that waited for it go out now, each above a fresh prompt. */
  #flushIdle(): void {
    if (this.#buf !== "" || this.#held.size === 0) return;
    const text = [...this.#held.values()].join("\n");
    this.#held.clear();
    this.announce(text);
  }

  #submit(): void {
    const text = this.#buf;
    this.#buf = "";
    const echoed = this.#prompting;
    this.#prompting = false;
    if (echoed) {
      this.#write("\n");
      // What happened while the line was typed, before what the line does.
      this.#flushHeld();
    }
    this.#emit({ kind: "line", text, echoed });
  }

  #interrupt(): void {
    const hadText = this.#buf !== "";
    // Clearing typed text doesn't count; two in a row on an empty line leave (as in Node's REPL).
    this.#interrupts = hadText ? 0 : this.#interrupts + 1;
    this.#buf = "";
    if (this.#prompting) this.#write("\n");
    this.#prompting = false;
    if (this.#interrupts >= 2) this.#onEnd();
    else this.#emit({ kind: "cancel", hadText, echoed: true });
  }
}

/** `text` as whole lines, cleaned. */
function lines(text: string): string {
  return `${text
    .split("\n")
    .map((l) => clean(l))
    .join("\n")}\n`;
}
