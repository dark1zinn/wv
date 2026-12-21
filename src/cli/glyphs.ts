import type { Config } from "../core/config/schema.ts";

export type StatusKind = "ok" | "info" | "warn" | "error";

/** Status glyphs per `ui.icons` (PLAN §17.5): never colour-only, so each has a distinct shape. */
export const STATUS_GLYPHS: Record<Config["ui"]["icons"], Record<StatusKind, string>> = {
  nerd: { ok: "\u{f00c}", info: "\u{f05a}", warn: "\u{f071}", error: "\u{f00d}" },
  unicode: { ok: "✓", info: "·", warn: "⚠", error: "✗" },
  ascii: { ok: "ok", info: "--", warn: "!!", error: "xx" },
};
