import { createCliRenderer } from "@opentui/core";
import { render } from "@opentui/solid";
import { Exit, type ExitCode } from "../cli/exit.ts";
import type { Config } from "../core/config/schema.ts";
import type { Paths } from "../core/paths.ts";
import type { RpcClient } from "../ipc/client.ts";
import { App } from "./app.tsx";
import { type QueryInput, type QueryOutput, resolveThemeName } from "./theme/detect.ts";
import { GLYPHS, type Glyphs } from "./theme/glyphs.ts";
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

/** What every component reads from the environment, fixed for the session (settings changes swap fields). */
export interface TuiEnv {
  client: RpcClient;
  config: Config;
  theme: Theme;
  /** Problems to show once the UI is up (an invalid custom theme, …). */
  warnings: string[];
  glyphs: Glyphs;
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
  let theme: Theme;
  try {
    theme = await loadTheme(themeName, opts.paths.themesDir);
  } catch (e) {
    if (!(e instanceof ThemeError)) throw e;
    warnings.push(e.message);
    theme = builtinTheme("wave");
  }

  // Connection failures surface as CLI errors on the normal screen, before the alternate screen is entered.
  const client = await opts.connect();
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const renderer = await createCliRenderer({
    stdin,
    stdout,
    screenMode: "alternate-screen",
    useMouse: true,
    // The keymap owns Ctrl-C (yank in the default keymap); `q`/`Q` quit.
    exitOnCtrlC: false,
    backgroundColor: theme.bg,
    onDestroy: () => finish(),
  });
  let code: ExitCode = Exit.ok;
  void client.closed.then(() => {
    // The daemon went away (crash, `wv daemon stop`): nothing in the UI can work without it.
    if (renderer.isDestroyed) return;
    code = Exit.daemonUnavailable;
    renderer.destroy();
  });
  const env: TuiEnv = {
    client,
    config: opts.config,
    theme,
    warnings,
    glyphs: GLYPHS[opts.config.ui.icons],
  };
  await render(() => <App env={env} quit={() => renderer.destroy()} />, renderer);
  await done;
  client.close();
  if (code !== Exit.ok) process.stderr.write("wv: lost the connection to wvd\n");
  return code;
}
