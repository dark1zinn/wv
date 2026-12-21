import type { ActionId } from "../keymap/index.ts";
import type { Store } from "../store/index.ts";
import { likedView } from "./liked.ts";
import { queueView } from "./queue.ts";
import { STUB_VIEWS } from "./stubs.ts";
import type { Command, ViewDef, ViewId } from "./types.ts";

/**
 * Every main-pane view by id (src/tui/README.md "Adding a view"). A view file exports its ViewDef; list it here,
 * replacing its stub.
 */
export const VIEWS: Record<ViewId, ViewDef> = {
  ...STUB_VIEWS,
  liked: likedView,
  queue: queueView,
};

export function viewDef(id: string): ViewDef | undefined {
  return Object.hasOwn(VIEWS, id) ? VIEWS[id as ViewId] : undefined;
}

/**
 * Actions handled the same way from every view and pane (after the current view's `onAction`, before the shell's
 * default): the fix-match dialog, for example. Return true when handled.
 */
export const ACTION_HOOKS: Partial<Record<ActionId, (count: number, store: Store) => boolean>> = {};

/** Extra palette commands, listed after the shell's (they may read the store when run). */
export const COMMANDS: Command[] = [];
