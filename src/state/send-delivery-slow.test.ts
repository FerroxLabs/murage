// H75 (1.0.26): a weak signal reads as "Slow connection", derived from the send outbox, never from a raw error.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOutbox, createSendDelivery, OUTBOX_GIVE_UP_MS, type OutboxEntry, type OutboxJournal, type SendOutcome } from "./send-delivery";
import * as connectivity from "@/lib/connectivity";
import { OfflineBand } from "@/components/shell/OfflineBand";
import { RemoteConnectionBanner } from "@/components/RemoteConnectionBanner";
import { readFileSync } from "node:fs";
import { t } from "@/lib/i18n";

// The pre-H75 client displayed connectivity unchanged and reported no slow sends.
const { bandConnectivity = (state) => state, combineConnectivity = (state) => state } = connectivity;
const SLOW_AFTER_MS = 8_000;
const slow = (delivery: ReturnType<typeof createSendDelivery>) => delivery.slow?.() ?? false;

function fakeStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
}
const plain = (sendId: string): OutboxEntry => ({ sendId, kind: "bot", botId: "b1", threadId: "t1", text: `words ${sendId}`, at: 1_000, attempts: 0 });
const drafted = (sendId: string): OutboxEntry => ({ ...plain(sendId), account: "owner", draft: { draftId: "owner:bot:b1:t1", attemptId: `a-${sendId}`, text: "w", requestText: "w", attachments: [] } });
const networkError = () => new Error("ECONNRESET raw detail"); // no HTTP answer at all

/** A journal that holds drafted entries until told otherwise, and lets a test settle one "from another tab". */
function fakeJournal() {
  const held = new Map<string, OutboxEntry>();
  const watchers = new Map<string, (o: SendOutcome | "gone") => void>();
  const journal: OutboxJournal = {
    entries: () => [...held.values()],
    classify: () => "record",
    holds: (e) => { held.set(e.sendId, e); return true; },
    settle: async (e) => { held.delete(e.sendId); return true; },
    bump: async () => {},
    watch: (e, settle) => { watchers.set(e.sendId, settle); return () => watchers.delete(e.sendId); },
  };
  return { journal, held, watchers };
}

afterEach(() => vi.unstubAllGlobals());

function rig(post: (e: OutboxEntry) => Promise<unknown>, journal?: OutboxJournal) {
  const storage = fakeStorage();
  vi.stubGlobal("localStorage", storage);
  const clock = { now: 2_000 };
  const timers: Array<() => void> = [];
  const changes: boolean[] = [];
  const ref: { d?: ReturnType<typeof createSendDelivery> } = {};
  const d = createSendDelivery({
    outbox: createOutbox(storage, journal, () => "owner"),
    post: (e) => post(e),
    now: () => clock.now,
    setTimer: (fn) => { timers.push(fn); return 0; },
    attemptTimer: () => () => {},
    onSlowChange: () => changes.push(slow(ref.d!)),
    showSending: () => {}, settleSending: () => {}, receipt: () => {}, recover: () => {},
  });
  ref.d = d;
  return { d, clock, timers, changes };
}
const bandText = (html: string) => html.replace(/<[^>]+>/g, "");
const band = (c: ReturnType<typeof combineConnectivity>, desktop: boolean) => renderToStaticMarkup(createElement(OfflineBand, { connectivity: c, desktop }));
const tick = () => new Promise((x) => setTimeout(x, 0));
const waitingAfterNetworkError = async (id: string, journal?: OutboxJournal, e: OutboxEntry = plain(id)) => {
  const r = rig(() => Promise.reject(networkError()), journal);
  await r.d.submit(e);
  return { ...r, waiting: [slow(r.d), r.changes.at(-1)] };
};

describe("slow connection, derived from the send outbox", () => {
  it("an attempt in flight past 8 s is slow (at exactly 8 s too); the ack clears it by itself", async () => {
    let ack: (v: unknown) => void = () => {};
    vi.useFakeTimers();
    try {
      const { d, clock, changes } = rig(() => new Promise((r) => { ack = r; }));
      const done = d.submit(plain("s1"));
      expect(slow(d)).toBe(false);
      clock.now += SLOW_AFTER_MS;
      vi.advanceTimersByTime(SLOW_AFTER_MS + 1); // the UI is told when the 8 s pass
      expect(slow(d)).toBe(true);
      expect(changes).toContain(true);
      ack({ ok: true });
      await done;
      expect(slow(d)).toBe(false);
      expect(changes.at(-1)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("a network failure waiting to retry is slow; the raw error never reaches the band", async () => {
    const { d, waiting } = await waitingAfterNetworkError("s2");
    expect(waiting).toEqual([true, true]);
    const html = band(combineConnectivity("online", slow(d)), false);
    expect(bandText(html)).toBe(t("ux.l2a.slow.phone"));
    expect(html).not.toContain("ECONNRESET");
    expect(bandText(band("slow", true))).toBe(t("ux.l2a.slow.desktop"));
  });

  it("an attempt that timed out on its own clock (408) is slow", async () => {
    const r = rig(() => Promise.reject(Object.assign(new Error("timed out"), { status: 408 })));
    await r.d.submit(plain("s2b"));
    expect(slow(r.d)).toBe(true);
  });

  it("M2: a server answer (503, DATABASE_BUSY, 502) means the link works, so a retry is not slow; neither is a refusal", async () => {
    for (const status of [503, 502, 429, 400]) {
      const r = rig(() => Promise.reject(Object.assign(new Error("server said"), { status })));
      await r.d.submit(plain(`m2-${status}`));
      expect(slow(r.d)).toBe(false);
    }
  });

  it("offline always wins over slow", () => {
    expect(combineConnectivity("offline", true)).toBe("offline");
    expect(combineConnectivity("online", true)).toBe("slow");
    expect(combineConnectivity("online", false)).toBe("online");
  });
});

describe("B1: the slow state clears on every way a waiting send can leave", () => {
  it("reconcile acks it (the server had it, only the reply was lost)", async () => {
    const { d, changes, waiting } = await waitingAfterNetworkError("x1");
    d.reconcile({ messageSendIds: new Set(["x1"]), pendingSendIds: new Set() });
    expect([waiting, slow(d), changes.at(-1)]).toEqual([[true, true], false, false]);
  });

  it("the give-up hands it back to the person", async () => {
    const { d, clock, timers, changes, waiting } = await waitingAfterNetworkError("x2");
    clock.now += OUTBOX_GIVE_UP_MS + 1;
    timers.shift()!();
    await tick();
    expect([waiting, slow(d), changes.at(-1)]).toEqual([[true, true], false, false]);
  });

  it("a refusal, or the person dismissing its chip", async () => {
    const { d, changes, waiting } = await waitingAfterNetworkError("x3");
    d.resolveRefused("x3");
    expect([waiting, slow(d), changes.at(-1)]).toEqual([[true, true], false, false]);
  });

  it("it is settled in another tab or by a delete (the draft record's watch)", async () => {
    const j = fakeJournal();
    const { d, changes, waiting } = await waitingAfterNetworkError("x4", j.journal, drafted("x4"));
    j.watchers.get("x4")!("gone");
    expect([waiting, slow(d), changes.at(-1)]).toEqual([[true, true], false, false]);
  });

  it.each(["acked", "gone"] as const)("it is settled elsewhere (%s) while its POST is still out: the line clears at once, not when the POST ends", async (outcome) => {
    const j = fakeJournal();
    const { d, clock, changes } = rig(() => new Promise(() => {}), j.journal); // a POST that never answers
    void d.submit(drafted("x5"));
    await tick();
    clock.now += SLOW_AFTER_MS;
    const pending = slow(d);
    j.watchers.get("x5")!(outcome);
    expect([pending, slow(d), changes.at(-1)], outcome).toEqual([true, false, false]);
  });
});

describe("a POST still out", () => {
  it("Send again pressed while it is out: the resend waits for that POST, so the line stays", async () => {
    const { d, clock } = rig(() => new Promise(() => {}));
    void d.submit(plain("y2"));
    await tick();
    clock.now += SLOW_AFTER_MS;
    void d.submit({ ...plain("y2"), resend: true });
    await tick();
    expect(slow(d)).toBe(true);
  });
});

describe("OfflineBand slow line", () => {
  it("is a calm status line with no button; renders nothing for online", () => {
    const phone = band("slow", false);
    expect(phone).toContain('role="status"');
    expect(bandText(phone)).toBe("Slow connection. Your messages are saved and will send when the signal improves.");
    expect(phone).not.toContain("<button");
    expect(bandText(band("slow", true))).toBe("Slow connection. Your messages are saved and will send when the connection improves.");
    expect(band("online", false)).toBe("");
    expect(phone).not.toMatch(/error|failed|fixed/i);
  });
});

describe("M1: the slow line yields only to RemoteConnectionBanner, and only while it shows", () => {
  it("a phone with the banner showing gets no slow band", () => {
    expect(bandConnectivity("slow", { canRender: true, showing: true })).toBe("online");
  });
  it("a phone with the banner not showing gets the slow band", () => {
    expect(bandConnectivity("slow", { canRender: true, showing: false })).toBe("slow");
  });
  it("a desktop (where the banner cannot render) gets the slow band", () => {
    expect(bandConnectivity("slow", { canRender: false, showing: true })).toBe("slow");
  });
  it("offline is never changed", () => {
    expect(bandConnectivity("offline", { canRender: true, showing: true })).toBe("offline");
  });

  it("the banner and the band read ONE notice: at every moment exactly one of them shows, never both, never neither", () => {
    const html = (notice: string | null) => ({
      banner: () => renderToStaticMarkup(createElement(RemoteConnectionBanner, { notice })),
      band: band(bandConnectivity("slow", { canRender: true, showing: notice !== null }), false),
    });
    const quiet = html(null), showing = html("Cannot reach your Murage right now.");
    expect(quiet.band).toContain('role="status"');
    expect(showing.band).toBe(""); // banner showing: no slow band
    expect(showing.banner()).toContain("Cannot reach your Murage");
    expect(quiet.banner()).toBe("");
    expect(bandText(quiet.band)).toBe(t("ux.l2a.slow.phone")); // banner not showing: the slow band
  });

  it("App calls useRemoteConnectionNotice once and hands it to both", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(app.match(/useRemoteConnectionNotice\(/g) ?? []).toHaveLength(1);
    expect(app.match(/<RemoteConnectionBanner notice=\{remoteNotice\} \/>/g)).toHaveLength(2);
    expect(app).toContain("showing: remoteNotice !== null");
  });
});
