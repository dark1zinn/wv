import { createCliRenderer } from "@opentui/core";
import { render } from "@opentui/solid";
import { Exit, type ExitCode } from "../cli/exit.ts";
import type { Config } from "../core/config/schema.ts";
import type { Paths } from "../core/paths.ts";
import { outdatedDaemon } from "../core/version.ts";
import type { RpcClient } from "../ipc/client.ts";
import { App } from "./app.tsx";
import { detectImages } from "./images/detect.ts";
import { type KeymapName, loadKeymapOverrides } from "./keymap/index.ts";
import { Store } from "./store/index.ts";
import {
  colorFgBgIsLight,
  type QueryInput,
  type QueryOutput,
  resolveThemeName,
} from "./theme/detect.ts";
import { builtinTheme, loadTheme, type Theme, ThemeError } from "./theme/themes.ts";

/** TUI entry (PLAN §17): detect the theme, connect to wvd, render <App/> until the user quits. */

export interface RunTuiOptions {
  config: Config;
  paths: Paths;
  env: Record<string, string | undefined>;
  /** Open the daemon connection as client "tui" (the CLI's autostart, `--socket`, `--no-daemon`). */
  connect(): Promise<RpcClient>;
  /** Terminal streams; default process.stdin/stdout. */
  stdin?: QueryInput & NodeJS.ReadStream;
  stdout?: QueryOutput & NodeJS.WriteStream;
}

/** Printed when the daemon connection drops while the TUI runs. */
export const DAEMON_LOST_MESSAGE =
  "wv: lost the connection to wvd (it stopped or crashed) — run `wv` again to restart it";

async function loadOverrides(paths: Paths, name: KeymapName) {
  const r = await loadKeymapOverrides(paths, name);
  return {
    overrides: r.overrides,
    problems: r.problems.map((p) => `${r.file}${p.key ? ` ${p.key}` : ""}: ${p.message}`),
  };
}

/** Run the TUI; resolves with the exit code once it is closed and the terminal is restored. */
export async function runTui(opts: RunTuiOptions): Promise<ExitCode> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const warnings: string[] = [];
  // Before OpenTUI owns stdin: a late OSC 11 reply would otherwise arrive as key presses.
  const themeName = await resolveThemeName(opts.config.ui.theme, {
    env: opts.env,
    input: stdin,
    output: stdout,
  });
  // Same reason: the graphics, cell-size and DA1 replies must arrive before OpenTUI reads stdin.
  const images = await detectImages({
    images: opts.config.ui.images,
    showArt: opts.config.ui.show_art,
    env: opts.env,
    stdin,
    stdout,
  });
  // `auto` chosen later (Settings, palette) can't query the terminal any more: reuse what was detected at startup.
  const autoName =
    opts.config.ui.theme === "auto"
      ? themeName
      : opts.env.NO_COLOR
        ? "mono"
        : colorFgBgIsLight(opts.env.COLORFGBG)
          ? "wave-light"
          : "wave";
  const themeFor = (name: string): Promise<Theme> =>
    loadTheme(name === "auto" ? autoName : name, opts.paths.themesDir);
  let theme: Theme;
  try {
    theme = await themeFor(themeName);
  } catch (e) {
    if (!(e instanceof ThemeError)) throw e;
    warnings.push(e.message);
    theme = builtinTheme("wave");
  }
  const keymap = await loadOverrides(opts.paths, opts.config.ui.keymap);
  warnings.push(...keymap.problems);

  // Connection failures surface as CLI errors on the normal screen, before the alternate screen is entered.
  const client = await opts.connect();
  const outdated = outdatedDaemon(client.hello.daemonVersion);
  if (outdated) warnings.push(outdated);
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const renderer = await createCliRenderer({
    stdin,
    stdout,
    screenMode: "alternate-screen",
    useMouse: opts.config.ui.mouse,
    // The keymap owns Ctrl-C (yank in the default keymap); `q`/`Q` quit.
    exitOnCtrlC: false,
    backgroundColor: theme.bg,
    onDestroy: () => finish(),
  });
  // Our kitty images are deleted while the session still writes (destroy closes it a microtask later).
  const quit = () => {
    store.art.dispose();
    renderer.destroy();
  };
  // How the TUI ends: set once, by the user (q/Q) or by the daemon going away.
  const ended: { exit: { code: ExitCode; message: string } | null } = { exit: null };
  const store = new Store({
    client,
    config: structuredClone(opts.config),
    theme,
    loadTheme: themeFor,
    loadOverrides: (name) => loadOverrides(opts.paths, name),
    overrides: keymap.overrides,
    warnings,
    width: renderer.width,
    height: renderer.height,
    exit: (code, message) => {
      ended.exit ??= { code, message };
      quit();
    },
    // The terminal may drop images across the suspend (alternate screen left and re-entered): send them again.
    redraw: () =>
      void renderer.suspend().then(() => {
        store.art.reset();
        return renderer.resume();
      }),
    copy: (text) => renderer.isOsc52Supported() && renderer.copyToClipboardOSC52(text),
    env: opts.env,
    themesDir: opts.paths.themesDir,
    images,
  });
  // `attach` also disposes the art on `destroy` (signals end the TUI without `quit`).
  store.art.attach(renderer);
  void client.closed.then(() => {
    // The daemon went away (crash, `wv daemon stop`): nothing in the UI can work without it.
    if (ended.exit || renderer.isDestroyed) return;
    ended.exit = { code: Exit.daemonUnavailable, message: DAEMON_LOST_MESSAGE };
    store.exiting = true;
    quit();
  });
  void store.start().catch((e: unknown) => {
    ended.exit ??= {
      code: Exit.daemonUnavailable,
      message: `wv: ${e instanceof Error ? e.message : String(e)}`,
    };
    quit();
  });
  await render(() => <App store={store} />, renderer);
  await done;
  // onDestroy fires before the terminal is handed back; `closed` resolves once the alternate screen is left. It rejects
  // when the terminal itself is gone (window closed): there is nothing to restore then, but the daemon connection must
  // still close, or it keeps this process alive with no terminal.
  await renderer.closed.catch(() => {});
  store.dispose();
  client.close();
  // The alternate screen is gone: the message lands on the user's normal screen.
  const end = ended.exit ?? { code: Exit.ok, message: "" };
  if (end.message)
    (end.code === Exit.ok ? process.stdout : process.stderr).write(`${end.message}\n`);
  return end.code;
}
