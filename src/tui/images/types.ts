/**
 * Terminal image support (PLAN §18), decided once at TUI start (before OpenTUI owns stdin) by `detect.ts` and used by
 * the renderers. Explicit `ui.images.protocol` values skip detection but still learn the tmux facts.
 */

/** How art is drawn. `none` = coloured initials block. */
export type ImageProtocol = "kitty" | "sixel" | "iterm" | "halfblock" | "none";

export interface ImageCaps {
  protocol: ImageProtocol;
  /** Running inside tmux: graphics sequences must be DCS-wrapped per chunk (`tmux.ts` `wrapTmux`). */
  tmux: boolean;
  /**
   * Human-readable reason for Settings ("kitty via tmux passthrough", "halfblock: no graphics reply",
   * "none: set by ui.images.protocol").
   */
  detail: string;
  /** Terminal cell size in px when the terminal reported it (CSI 16 t); null → renderers use OpenTUI's or 8×16. */
  cell: { width: number; height: number } | null;
}
