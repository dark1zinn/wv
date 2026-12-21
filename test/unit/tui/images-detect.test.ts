import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { detectImages, type DetectImagesOptions } from "../../../src/tui/images/detect.ts";
import {
  type TmuxResult,
  tmuxPassthrough,
  tmuxUpdateEnvironment,
  wrapTmux,
} from "../../../src/tui/images/tmux.ts";

/** What the fake terminal sends back for one probe write: each chunk is a separate `data` event, in order. */
type Reply = string[];

/** A TTY whose terminal answers a probe through `answer(query)`, chunk by chunk, asynchronously. */
class FakeTty extends EventEmitter {
  isTTY = true;
  rawCalls: boolean[] = [];
  paused = true;
  written: string[] = [];
  constructor(
    private readonly answer: (query: string) => Reply,
    public isRaw = false,
  ) {
    super();
  }
  setRawMode(on: boolean) {
    this.isRaw = on;
    this.rawCalls.push(on);
  }
  resume() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  out = {
    isTTY: true,
    write: (s: string) => {
      this.written.push(s);
      void (async () => {
        for (const c of this.answer(s)) {
          await Promise.resolve();
          this.emit("data", Buffer.from(c, "latin1"));
        }
      })();
    },
  };
}

/** The id of the kitty query in `q` (wrapped or not), so the fake can answer it. */
const kittyId = (q: string) => /_Gi=(\d+),/.exec(q)?.[1] ?? null;
const kittyOk = (q: string) => `\x1b_Gi=${kittyId(q)};OK\x1b\\`;
const CELL = "\x1b[6;20;10t";

/** A fake tmux: `responses` maps the joined argv to stdout (missing → exit 1); every call is recorded. */
function fakeTmux(responses: Record<string, string>) {
  const calls: string[] = [];
  const run = async (args: readonly string[]): Promise<TmuxResult> => {
    const key = args.join(" ");
    calls.push(key);
    const out = responses[key];
    return out === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: out };
  };
  return { run, calls };
}

const AUTO = { protocol: "auto", tmux_passthrough: "auto" } as const;

async function detect(
  tty: FakeTty,
  env: Record<string, string>,
  over: Partial<DetectImagesOptions> = {},
) {
  return detectImages({
    images: AUTO,
    showArt: true,
    env,
    stdin: tty,
    stdout: tty.out,
    run: fakeTmux({}).run,
    timeoutMs: 150,
    ...over,
  });
}

test("kitty answering the graphics query gets kitty, ending at DA1 with the cell size", async () => {
  const tty = new FakeTty((q) => [kittyOk(q) + CELL + "\x1b[?62;22c"]);
  const t0 = performance.now();
  const caps = await detect(
    tty,
    { TERM: "xterm-kitty", COLORTERM: "truecolor" },
    { timeoutMs: 2000 },
  );
  expect(performance.now() - t0).toBeLessThan(1000);
  expect(caps).toEqual({
    protocol: "kitty",
    tmux: false,
    detail: "kitty graphics (kitty)",
    cell: { width: 10, height: 20 },
  });
  // Graphics query first, DA1 last: the DA1 reply proves everything before it has been answered.
  expect(tty.written[0]!.endsWith("\x1b[16t\x1b[c")).toBe(true);
});

test("a reply split into single bytes is still read", async () => {
  const tty = new FakeTty((q) => [...(kittyOk(q) + CELL + "\x1b[?62;22c")]);
  const caps = await detect(tty, { TERM: "xterm-ghostty" }, { timeoutMs: 2000 });
  expect(caps.protocol).toBe("kitty");
  expect(caps.cell).toEqual({ width: 10, height: 20 });
});

test("a graphics reply for another image id doesn't count", async () => {
  const tty = new FakeTty(() => ["\x1b_Gi=7;OK\x1b\\\x1b[?62c"]);
  const caps = await detect(tty, {
    TERM: "xterm-kitty",
    COLORTERM: "truecolor",
  });
  expect(caps.protocol).toBe("halfblock");
});

test("no reply at all waits out the timeout and falls back", async () => {
  const tty = new FakeTty(() => []);
  const t0 = performance.now();
  // The probe's own timeout is the behaviour under test: a short real one.
  const caps = await detect(tty, { COLORTERM: "24bit" }, { timeoutMs: 60 });
  expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
  expect(caps).toEqual({
    protocol: "halfblock",
    tmux: false,
    detail: "halfblock: no reply from the terminal",
    cell: null,
  });
});

test("stdin is left paused and in the raw mode it was found in", async () => {
  for (const wasRaw of [false, true]) {
    const tty = new FakeTty(() => ["\x1b[?62c"], wasRaw);
    await detect(tty, {});
    expect(tty.isRaw).toBe(wasRaw);
    expect(tty.rawCalls).toEqual([true, wasRaw]);
    expect(tty.paused).toBe(true);
    expect(tty.listenerCount("data")).toBe(0);
  }
});

test("tmux: waits past tmux's own DA1 for the outer graphics reply", async () => {
  const { run, calls } = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    "display -p #{client_termname}\t#{client_termtype}\t#{client_termfeatures}":
      "xterm-kitty\tkitty(0.39.1)\n",
    "show-environment -g": "TERM_PROGRAM=tmux\n",
    "show-environment": "-KITTY_WINDOW_ID\n",
  });
  // tmux answers DA1 (and its own cell size) at once; the outer terminal's replies come in later events.
  const tty = new FakeTty((q) => ["\x1b[6;32;16t\x1b[?1;2c", kittyOk(q), CELL + "\x1b[0n"]);
  const caps = await detect(
    tty,
    { TMUX: "/tmp/tmux-1000/default,1,0", TERM: "tmux-256color" },
    {
      run,
      timeoutMs: 2000,
    },
  );
  expect(caps).toEqual({
    protocol: "kitty",
    tmux: true,
    detail: "kitty via tmux passthrough",
    cell: { width: 10, height: 20 },
  });
  const q = tty.written[0]!;
  const id = kittyId(q);
  expect(q).toContain(wrapTmux(`\x1b_Gi=${id},s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\`));
  // DA1 goes to tmux unwrapped.
  expect(q.endsWith("\x1b[c")).toBe(true);
  expect(calls).not.toContain("set -p allow-passthrough on");
});

test("tmux: auto enables passthrough for the pane when it is off", async () => {
  const { run, calls } = fakeTmux({
    "show -Apv allow-passthrough": "off\n",
    "set -p allow-passthrough on": "",
    "display -p #{client_termname}\t#{client_termtype}\t#{client_termfeatures}":
      "xterm-ghostty\t\n",
  });
  const tty = new FakeTty((q) => ["\x1b[?1;2c", kittyOk(q) + "\x1b[0n"]);
  const caps = await detect(tty, { TMUX: "x" }, { run });
  expect(calls).toContain("set -p allow-passthrough on");
  expect(caps.protocol).toBe("kitty");
  expect(caps.detail).toBe("kitty via tmux passthrough (enabled for this pane)");
});

test("tmux: passthrough off sends no graphics query and says why", async () => {
  const { run, calls } = fakeTmux({ "show -Apv allow-passthrough": "on\n" });
  const tty = new FakeTty(() => ["\x1b[?1;2c"]);
  const caps = await detect(
    tty,
    { TMUX: "x", TERM_PROGRAM: "tmux", COLORTERM: "truecolor" },
    { run, images: { protocol: "auto", tmux_passthrough: "off" } },
  );
  expect(tty.written[0]).not.toContain("_G");
  expect(calls.some((c) => c.startsWith("set"))).toBe(false);
  expect(caps).toMatchObject({
    protocol: "halfblock",
    tmux: true,
    detail: "halfblock: ui.images.tmux_passthrough is off",
  });
});

const CLIENT = "display -p #{client_termname}\t#{client_termtype}\t#{client_termfeatures}";

test("tmux on auto: a sixel terminal gets text, whatever tmux's DA1 says", async () => {
  // tmux built with sixel lists 4 in its own DA1; sixel images still don't survive splits and window switches.
  const answer = () => ["\x1b[?1;2;4c", "\x1b[0n"];
  const env = { TMUX: "x", COLORTERM: "truecolor" };
  const foot = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    [CLIENT]: "foot\tfoot(1.21.0)\tbpaste,clipboard,RGB,sixel,title\n",
  });
  expect(await detect(new FakeTty(answer), env, { run: foot.run })).toEqual({
    protocol: "halfblock",
    tmux: true,
    detail: "halfblock: sixel/iTerm2 images don't survive tmux redraws",
    cell: null,
  });
  const plain = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    [CLIENT]: "alacritty\t\tbpaste,clipboard,RGB,title\n",
  });
  expect(await detect(new FakeTty(answer), env, { run: plain.run })).toMatchObject({
    protocol: "halfblock",
    detail: "halfblock: terminal has no image protocol",
  });
});

test("tmux on auto: the outer terminal comes from tmux, not the stale process environment", async () => {
  const { run } = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    [CLIENT]: "xterm-256color\tWezTerm 20240203\n",
  });
  // The server was started from kitty, but a WezTerm client is attached: kitty must not be chosen, nor iTerm2 in tmux.
  const tty = new FakeTty((q) => ["\x1b[?1;2c", kittyOk(q) + "\x1b[0n"]);
  const caps = await detect(tty, { TMUX: "x", KITTY_WINDOW_ID: "1" }, { run });
  expect(caps).toMatchObject({
    protocol: "none",
    detail: "none: sixel/iTerm2 images don't survive tmux redraws; no truecolor (COLORTERM)",
  });
});

test("tmux: explicit sixel and iterm are used, with a warning about placement", async () => {
  const { run } = fakeTmux({
    "show -Apv allow-passthrough": "on\n",
    [CLIENT]: "foot\t\tRGB,sixel\n",
  });
  const answer = () => ["\x1b[?1;2;4c"];
  const sixel = await detect(
    new FakeTty(answer),
    { TMUX: "x" },
    {
      run,
      images: { protocol: "sixel", tmux_passthrough: "auto" },
    },
  );
  expect(sixel).toMatchObject({
    protocol: "sixel",
    detail: "sixel: set by ui.images.protocol; may be misplaced in tmux",
  });
  const iterm = await detect(
    new FakeTty(answer),
    { TMUX: "x" },
    {
      run,
      images: { protocol: "iterm", tmux_passthrough: "auto" },
    },
  );
  expect(iterm).toMatchObject({
    protocol: "iterm",
    detail: "iterm via tmux passthrough: set by ui.images.protocol; may be misplaced in tmux",
  });
});

test("WezTerm answers kitty and sixel but gets iTerm2 inline images (no placeholders)", async () => {
  const tty = new FakeTty((q) => [kittyOk(q) + "\x1b[?65;4;6;18;22c"]);
  const caps = await detect(tty, {
    TERM_PROGRAM: "WezTerm",
    COLORTERM: "truecolor",
  });
  expect(caps).toMatchObject({
    protocol: "iterm",
    detail: "iterm: WezTerm inline images",
  });
});

test("iTerm2 over ssh is recognised by LC_TERMINAL", async () => {
  const tty = new FakeTty(() => ["\x1b[?62;4c"]);
  const caps = await detect(tty, {
    LC_TERMINAL: "iTerm2",
    TERM: "xterm-256color",
  });
  expect(caps.protocol).toBe("iterm");
});

test("Konsole answering the kitty query is not trusted with placeholders", async () => {
  const tty = new FakeTty((q) => [kittyOk(q) + "\x1b[?62;22c"]);
  const caps = await detect(tty, {
    KONSOLE_VERSION: "250401",
    COLORTERM: "truecolor",
  });
  expect(caps).toMatchObject({
    protocol: "halfblock",
    detail: "halfblock: Konsole has kitty graphics without known placeholder support",
  });
});

test("foot: DA1 with attribute 4 gets sixel", async () => {
  const tty = new FakeTty(() => ["\x1b[?62;4;22c"]);
  const caps = await detect(tty, { TERM: "foot", COLORTERM: "truecolor" });
  expect(caps).toMatchObject({ protocol: "sixel", detail: "sixel" });
});

test("Alacritty: truecolor without graphics gets halfblock; no truecolor gets none", async () => {
  const answer = () => ["\x1b[?6c"];
  expect(
    await detect(new FakeTty(answer), {
      TERM: "alacritty",
      COLORTERM: "truecolor",
    }),
  ).toEqual({
    protocol: "halfblock",
    tmux: false,
    detail: "halfblock: terminal has no image protocol",
    cell: null,
  });
  const caps = await detect(new FakeTty(answer), { TERM: "xterm-256color" });
  expect(caps).toMatchObject({
    protocol: "none",
    detail: "none: terminal has no image protocol; no truecolor (COLORTERM)",
  });
});

test("art off or not a TTY: none without writing anything", async () => {
  const tty = new FakeTty(() => []);
  expect((await detect(tty, {}, { showArt: false })).detail).toBe("none: art is off (ui.show_art)");
  tty.isTTY = false;
  expect((await detect(tty, {})).detail).toBe("none: not a terminal");
  expect(tty.written).toEqual([]);
});

test("explicit protocol is used as given, still asking for the cell size", async () => {
  const tty = new FakeTty(() => [CELL + "\x1b[?62c"]);
  const caps = await detect(
    tty,
    { TERM: "xterm-256color" },
    {
      images: { protocol: "kitty", tmux_passthrough: "auto" },
    },
  );
  expect(caps).toEqual({
    protocol: "kitty",
    tmux: false,
    detail: "kitty: set by ui.images.protocol",
    cell: { width: 10, height: 20 },
  });
  expect(tty.written[0]).not.toContain("_G");
});

test("explicit kitty in tmux without passthrough falls back; explicit sixel doesn't need it", async () => {
  const { run } = fakeTmux({ "show -Apv allow-passthrough": "off\n" });
  const answer = () => ["\x1b[?1;2c"];
  const env = { TMUX: "x", COLORTERM: "truecolor" };
  const kitty = await detect(new FakeTty(answer), env, {
    run,
    images: { protocol: "kitty", tmux_passthrough: "auto" },
  });
  expect(kitty).toMatchObject({
    protocol: "halfblock",
    tmux: true,
    detail: "halfblock: kitty needs tmux passthrough (tmux allow-passthrough is off)",
  });
  const sixel = await detect(new FakeTty(answer), env, {
    run,
    images: { protocol: "sixel", tmux_passthrough: "off" },
  });
  // Kept as configured, with the missing client support named.
  expect(sixel).toMatchObject({
    protocol: "sixel",
    detail:
      "sixel: set by ui.images.protocol; tmux has sixel but the terminal doesn't (client_termfeatures)",
  });
});

test("tmux: force assumes passthrough without asking tmux", async () => {
  const { run, calls } = fakeTmux({});
  const tty = new FakeTty((q) => ["\x1b[?1;2c", kittyOk(q) + "\x1b[0n"]);
  const caps = await detect(
    tty,
    { TMUX: "x", TERM: "xterm-kitty" },
    {
      run,
      images: { protocol: "auto", tmux_passthrough: "force" },
    },
  );
  expect(calls.some((c) => c.includes("allow-passthrough"))).toBe(false);
  expect(caps.protocol).toBe("kitty");
});

test("tmuxPassthrough falls back to the global option and reports old tmux as null", async () => {
  expect(await tmuxPassthrough(fakeTmux({ "show -gv allow-passthrough": "all\n" }).run)).toBe(
    "all",
  );
  expect(await tmuxPassthrough(fakeTmux({}).run)).toBeNull();
  expect(
    await tmuxUpdateEnvironment(
      fakeTmux({ "show -gv update-environment": "DISPLAY\nKITTY_WINDOW_ID\n" }).run,
    ),
  ).toEqual(["DISPLAY", "KITTY_WINDOW_ID"]);
});

test("wrapTmux doubles every ESC inside the DCS", () => {
  expect(wrapTmux("\x1b_Ga=q\x1b\\")).toBe("\x1bPtmux;\x1b\x1b_Ga=q\x1b\x1b\\\x1b\\");
});
