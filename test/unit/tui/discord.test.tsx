import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { discordChip } from "../../../src/tui/components/frame.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import { GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** Discord presence in the TUI: the title chip, private mode (P / palette) and the mirror kept by `discord.changed`. */

let h: Harness | undefined;
let t: TestRendererSetup | undefined;
afterEach(() => {
  t?.renderer.destroy();
  t = undefined;
  h?.close();
  h = undefined;
});

type Seed = NonNullable<Parameters<typeof storeWithFake>[0]>["seed"];

async function start(seed?: Seed): Promise<Store> {
  h = await storeWithFake(seed ? { seed } : {});
  return h.store;
}

const setCalls = () => h!.fake.calls.filter((c) => c.method === "discord.set").map((c) => c.params);
const lastToast = (s: Store) => s.toasts.at(-1);

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("title chip", () => {
  test("connected, private, searching and off read differently without colour", async () => {
    const s = await start((st) => void (st.discord.running = true));
    expect(discordChip(s)).toEqual({ text: "◆ Discord", fg: "disc" });

    h!.fake.state.discord.private = true;
    await s.refetchNow("discord");
    expect(discordChip(s)).toEqual({ text: "◇ Discord: private", fg: "text_dim" });

    h!.fake.state.discord = { private: false, running: false };
    await s.refetchNow("discord");
    expect(discordChip(s)).toEqual({ text: "○ Discord", fg: "text_dim" });

    h!.fake.state.config.discord.enabled = false;
    await s.refetchNow("discord");
    expect(discordChip(s)).toEqual({ text: "○ Discord", fg: "text_dim" });
  });

  test("ascii icons keep the states apart", async () => {
    const s = await start((st) => void (st.discord.private = true));
    s.glyphs = GLYPHS.ascii;
    expect(discordChip(s).text).toBe("- Discord: private");
  });

  test("the title bar shows private mode at once", async () => {
    const s = await start((st) => void (st.discord.running = true));
    t = await renderFrame(s, 120, 36);
    expect(t.captureCharFrame().split("\n")[0]).toEndWith("◆ Discord ");
    s.key("P");
    await t.renderOnce();
    expect(t.captureCharFrame().split("\n")[0]).toEndWith("◇ Discord: private ");
  });

  test("discord.changed keeps the mirror fresh", async () => {
    const s = await start();
    expect(s.d.discord?.state).toBe("searching");
    h!.fake.state.discord.running = true;
    h!.fake.emit("discord.changed", h!.fake.discordView());
    await until(() => s.d.discord?.state === "connected");
    expect(discordChip(s).text).toBe("◆ Discord");
  });
});

describe("private mode", () => {
  test("P hides presence optimistically, the reply reconciles, and P shows it again", async () => {
    const s = await start((st) => void (st.discord.running = true));
    s.key("P");
    expect(s.d.discord).toMatchObject({ private: true, state: "private", activity: null });
    await s.idle();
    expect(setCalls()).toEqual([{ private: true }]);
    expect(h!.fake.state.discord.private).toBe(true);
    expect(lastToast(s)).toMatchObject({
      level: "info",
      text: "Discord presence hidden (private mode)",
    });

    s.run("discordPrivate");
    await s.idle();
    expect(setCalls()).toEqual([{ private: true }, { private: false }]);
    expect(s.d.discord?.state).toBe("connected");
    expect(lastToast(s)?.text).toBe("Discord presence visible again");
  });

  test("turning private mode off while Discord isn't running says so", async () => {
    const s = await start((st) => void (st.discord.private = true));
    s.key("P");
    await s.idle();
    expect(s.d.discord?.state).toBe("searching");
    expect(lastToast(s)?.text).toBe("Discord presence visible again · shown when Discord starts");
  });

  test("a failed call puts the old state back and reports the error", async () => {
    const s = await start((st) => {
      st.discord.running = true;
      st.failures.set("discord.set", "presence store is read-only");
    });
    s.key("P");
    expect(s.d.discord?.private).toBe(true);
    await s.idle();
    expect(s.d.discord).toMatchObject({ private: false, state: "connected" });
    expect(discordChip(s).text).toBe("◆ Discord");
    expect(s.toasts.map((x) => x.text)).not.toContain("Discord presence hidden (private mode)");
    expect(lastToast(s)).toMatchObject({ level: "error", text: "presence store is read-only" });
  });

  test("two quick presses end where the second left it", async () => {
    const s = await start((st) => void (st.discord.running = true));
    s.key("P");
    s.key("P");
    expect(s.d.discord?.private).toBe(false);
    await s.idle();
    expect(setCalls()).toEqual([{ private: true }, { private: false }]);
    expect(h!.fake.state.discord.private).toBe(false);
    // The first set's discord.changed arrives while the second is in flight: it must not win.
    await Bun.sleep(20);
    expect(s.d.discord).toMatchObject({ private: false, state: "connected" });
  });

  test("with presence off it says so instead of toggling", async () => {
    const s = await start((st) => void (st.config.discord.enabled = false));
    s.key("P");
    await s.idle();
    expect(setCalls()).toEqual([]);
    expect(s.d.discord?.private).toBe(false);
    expect(lastToast(s)).toMatchObject({
      level: "warn",
      text: "Discord presence is off — turn it on in Accounts or Settings",
    });
  });
});
