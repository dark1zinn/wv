import { TextAttributes } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { Show } from "solid-js";
import { geometry } from "./layout.ts";
import type { TuiEnv } from "./main.tsx";
import { pad, truncEnd } from "./text.ts";

/**
 * Root component. Placeholder frame (title bar + mode line, DemoSpec §2.1/§2.4) until the Shell lands the panes,
 * keymap and store; `q` quits.
 */
export function App(props: { env: TuiEnv; quit: () => void }) {
  const dims = useTerminalDimensions();
  const geo = () => geometry(dims().width, dims().height, { showInfo: false });
  const th = props.env.theme;
  const hint = "␣ play/pause · ↵ play · / filter · : commands · 1-8 views · ? help";
  const right = "mpv · none";

  useKeyboard((key) => {
    if (key.name === "q" && !key.ctrl && !key.meta) props.quit();
  });

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={th.bg}>
      <Show when={geo().titleY !== null}>
        <box height={1} flexDirection="row" backgroundColor={th.surface}>
          <text fg={th.text} bg={th.surface}>
            {" "}
          </text>
          <text fg={th.accent_text} bg={th.accent} attributes={TextAttributes.BOLD}>
            {" wv "}
          </text>
        </box>
      </Show>
      <box flexGrow={1} />
      <box height={1} flexDirection="row" backgroundColor={th.bg}>
        <text fg={th.accent_text} bg={th.accent} attributes={TextAttributes.BOLD}>
          {" NORMAL "}
        </text>
        <text fg={th.text_dim} bg={th.bg}>
          {` ${pad(hint, Math.max(0, geo().W - 9 - right.length - 2))} `}
        </text>
        <text fg={th.text_dim} bg={th.bg}>
          {truncEnd(right, Math.max(0, geo().W - 9))}
        </text>
      </box>
    </box>
  );
}
