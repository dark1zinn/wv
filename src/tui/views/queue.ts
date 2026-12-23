import type { QueueView, TrackInfo } from "../../ipc/protocol.ts";
import { endSelection, keyFor, paste } from "../store/actions.ts";
import { step } from "../store/cursor.ts";
import type { Store } from "../store/index.ts";
import { trackRow } from "./tracks.ts";
import type { Row, SelectableRow, ViewDef } from "./types.ts";

/**
 * Queue (DemoSpec §3.5, §7.10): `Now playing`, `Next up · N`, and the autoplay suggestions. Enter plays a queue row;
 * on an autoplay row it appends the track and plays it. Remove, move, paste, undo and redo go through queue.* IPC.
 */

/** What a queue row stands for: a queue index, or an autoplay suggestion index. */
export type QueueRowData = { queue: number } | { autoplay: number };

function rowData(r: SelectableRow | undefined): QueueRowData | undefined {
  if (r?.type !== "track" || typeof r.data !== "object" || r.data === null) return undefined;
  if ("queue" in r.data && typeof r.data.queue === "number") return { queue: r.data.queue };
  if ("autoplay" in r.data && typeof r.data.autoplay === "number")
    return { autoplay: r.data.autoplay };
  return undefined;
}

/** Queue rows from a QueueView (exported for tests and the right pane). */
export function queueRows(q: QueueView | null): Row[] {
  const rows: Row[] = [{ type: "header", text: "Now playing" }];
  const index = q?.index ?? -1;
  const items = q?.items ?? [];
  const cur = items[index];
  if (cur)
    rows.push(
      trackRow(cur.track, index + 1, { id: `q${index}`, playing: true, data: { queue: index } }),
    );
  else rows.push({ type: "header", text: "  nothing playing", style: "note" });
  const next = items.slice(index + 1);
  rows.push({ type: "header", text: `Next up · ${Math.max(0, items.length - index - 1)}` });
  for (const it of next)
    rows.push(
      trackRow(it.track, it.index + 1, {
        id: `q${it.index}`,
        playing: false,
        data: { queue: it.index },
      }),
    );
  const auto = q?.autoplay;
  if (auto?.enabled && auto.items.length) {
    rows.push({ type: "header", text: `Autoplay · from ${auto.source ?? "radio"}` });
    for (const it of auto.items)
      rows.push(
        trackRow(it.track, "+", {
          id: `a${it.index}`,
          playing: false,
          data: { autoplay: it.index },
        }),
      );
  }
  return rows;
}

/** Remove these rows from the queue (the playing track and autoplay suggestions stay, with a message). */
export function removeQueued(s: Store, sel: readonly (QueueRowData | undefined)[]): void {
  const q = s.d.queue;
  if (!q) return;
  const indices = sel.flatMap((d) => (d && "queue" in d && d.queue !== q.index ? [d.queue] : []));
  if (!indices.length) {
    if (sel.some((d) => d && "autoplay" in d))
      s.toast("Autoplay suggestions can’t be removed — they only play when the queue ends", "warn");
    else
      s.toast(
        `The playing track can’t be removed — skip it with ${keyFor(s, "next") ?? ">"}`,
        "warn",
      );
    endSelection(s);
    return;
  }
  s.ui.yank = indices.map((i) => q.items[i]!.track.id);
  // Optimistic: drop the rows now; the reply replaces the queue.
  const drop = new Set(indices);
  const before = indices.filter((i) => i < q.index).length;
  s.setQueue({
    ...q,
    index: q.index - before,
    items: q.items.filter((it) => !drop.has(it.index)).map((it, i) => ({ ...it, index: i })),
  });
  endSelection(s);
  void s.call("queue.remove", { indices }).then((r) => {
    if (r) s.setQueue(r);
    else void s.refetchNow("queue");
  });
  const undo = keyFor(s, "undo");
  s.toast(`Removed ${indices.length} from queue${undo ? ` (${undo} to undo)` : ""}`);
}

/** Move a queue row up or down by one; false when it can't. */
export function moveInQueue(s: Store, data: QueueRowData | undefined, d: -1 | 1): boolean {
  const q = s.d.queue;
  if (!q || !data || !("queue" in data)) return false;
  const from = data.queue;
  const to = from + d;
  // Only the upcoming part reorders: the playing track and history stay put.
  if (from <= q.index || to <= q.index || to >= q.items.length) return false;
  const items = [...q.items];
  const [it] = items.splice(from, 1);
  items.splice(to, 0, it!);
  s.setQueue({ ...q, items: items.map((x, i) => ({ ...x, index: i })) });
  void s.call("queue.move", { from, to }).then((r) => {
    if (r) s.setQueue(r);
    else void s.refetchNow("queue");
  });
  return true;
}

/** Play a queue row, or an autoplay suggestion (it joins the queue at the end). */
export function playQueued(s: Store, data: QueueRowData, track: TrackInfo): void {
  if ("queue" in data) {
    // Jump within the queue: no rebuild, no undo entry, autoplay suggestions stay.
    void s.call("player.play", { index: data.queue }).then((r) => r && s.setPlayer(r));
    return;
  }
  const end = s.d.queue?.items.length ?? 0;
  void s
    .call("queue.add", { trackIds: [track.id], position: "end" })
    .then((q) => q && s.call("player.play", { index: end }))
    .then((r) => r && s.setPlayer(r));
}

export const queueView: ViewDef = {
  id: "queue",
  kind: "tracks",
  title: () => "Queue",
  crumb: () => ["Queue"],
  rows: ({ store }) => queueRows(store.d.queue),
  foot({ store }) {
    const p = store.d.player;
    const n = store.d.queue?.items.length ?? 0;
    return `${n} in queue · repeat ${p?.repeat ?? "off"}${p?.shuffle ? " · shuffle" : ""}`;
  },
  enter({ store }) {
    void store.refetchNow("queue");
  },
  open(row, { store }) {
    const data = rowData(row);
    if (!data || row.type !== "track") return false;
    playQueued(store, data, row.track);
    return true;
  },
  onAction(action, _count, { store }) {
    switch (action) {
      case "remove":
        removeQueued(store, store.selectedRows().map(rowData));
        return true;
      case "moveUp":
      case "moveDown": {
        const d = action === "moveUp" ? -1 : 1;
        const c = store.cursor();
        if (moveInQueue(store, rowData(store.currentRow()), d))
          c.cur = step(store.rows(), c.cur, d);
        return true;
      }
      case "pasteAfter":
      case "pasteBefore": {
        const data = rowData(store.currentRow());
        const at =
          data && "queue" in data ? data.queue + (action === "pasteAfter" ? 1 : 0) : "next";
        paste(store, at);
        return true;
      }
      default:
        return false;
    }
  },
};
