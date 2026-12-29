// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionPanel } from "./AttentionPanel";
import { setLocale, t } from "@/lib/i18n";
import type { AttentionItems, AttentionResult, AttentionWindowBridge } from "./bridge";
import { createRequire } from "node:module";
import { notifySurfaceDefaults } from "../../shared/notify-surfaces.mjs";

let root: Root, container: HTMLDivElement, change: () => void;
let bridge: AttentionWindowBridge, data: AttentionItems, rev = 0;
const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent === label)!;
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
const enter = async (node: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await setLocale("en");
  rev = 0;
  data = { ok: true, rev: 0, openToken: "app", items: [{ cardId: "card", display: { botName: "Chief", title: "Read notes", willRun: "cat notes.txt\ncat details.txt" }, level: "", actionToken: "action", openToken: "open" }], running: [], receipts: [], chief: { name: "Chief" } };
  bridge = { items: vi.fn(async () => ({ ...data, rev: ++rev })), act: vi.fn(async () => ({ ok: true })), open: vi.fn(async () => ({ ok: true })),
    sendToChief: vi.fn(async () => ({ ok: true })), sendToPinned: vi.fn(async () => ({ ok: true })), pauseAutomations: vi.fn(async () => ({ ok: true })),
    onChange: vi.fn(cb => { change = cb; return vi.fn(); }) };
  window.attentionWindow = bridge;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete window.attentionWindow; });
const mount = async () => { await act(async () => { root.render(<AttentionPanel />); }); };

describe("attention panel", () => {
  it("shows the entire detail and sends one Allow across a double click", async () => {
    let finish!: (value: AttentionResult) => void;
    bridge.act = vi.fn(() => new Promise<AttentionResult>(resolve => { finish = resolve; }));
    await mount(); expect(container.querySelector("pre")!.textContent).toBe(data.items[0]!.display!.willRun);
    await act(async () => { const allow = button(t("trayPanel.allow")); allow.click(); allow.click(); });
    expect(bridge.act).toHaveBeenCalledTimes(1); expect(bridge.act).toHaveBeenCalledWith("action", "allow", undefined);
    expect(button(t("trayPanel.deny")).disabled).toBe(true);
    await act(async () => { finish({ ok: false, reason: "locked" }); });
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("trayPanel.refusedLocked"));
    await click(t("trayPanel.allow")); expect(bridge.act).toHaveBeenCalledTimes(1);
  });
  it.each([["card", "trayPanel.refusedCard"], ["unknown", "trayPanel.refusedOpen"]] as const)("explains %s refusals", async (reason, key) => {
    bridge.act = vi.fn(async () => ({ ok: false, reason })); await mount(); await click(t("trayPanel.deny"));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t(key));
  });
  it("Reply requires words, counts remaining characters and sends cleaned text", async () => {
    await mount(); await click(t("trayPanel.reply"));
    const input = container.querySelector("textarea")!;
    expect(input.maxLength).toBe(2000); expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
    await enter(input, "  Please\nwait  ");
    expect(container.textContent).toContain(t("trayPanel.remaining", { count: 2000 - input.value.length }));
    await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledTimes(1); expect(bridge.act).toHaveBeenCalledWith("action", "reply", "Please\nwait");
  });
  it("Open-only shows no answer controls and Open never calls act", async () => {
    data.items[0] = { cardId: "card", display: null, level: "", openToken: "open" };
    await mount(); expect(button(t("trayPanel.allow"))).toBeUndefined(); expect(button(t("trayPanel.reply"))).toBeUndefined();
    await click(t("trayPanel.open")); expect(bridge.open).toHaveBeenCalledTimes(1); expect(bridge.open).toHaveBeenCalledWith("open"); expect(bridge.act).not.toHaveBeenCalled();
  });
  it("reads only on mount or push, replaces old cards, limits receipts, and unsubscribes", async () => {
    const unsubscribe = vi.fn(); bridge.onChange = vi.fn(cb => { change = cb; return unsubscribe; });
    data.receipts = [1, 2, 3, 4].map(n => ({ text: `receipt ${n}` }));
    await mount(); expect(bridge.items).toHaveBeenCalledTimes(1); expect(container.textContent).not.toContain("receipt 1");
    data = { ...data, items: [] }; await act(async () => { change(); });
    expect(bridge.items).toHaveBeenCalledTimes(2); expect(container.textContent).not.toContain("cat notes.txt");
    await act(async () => { root.render(null); }); expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
  it("keeps a typed reply through a pending push and fresh tokens for the same card", async () => {
    await mount(); await click(t("trayPanel.reply"));
    await enter(container.querySelector("textarea")!, "Please wait for my notes");
    let finish!: (value: AttentionItems) => void;
    bridge.items = vi.fn(() => new Promise<AttentionItems>(resolve => { finish = resolve; }));
    await act(async () => { change(); });
    expect(container.querySelector("textarea")!.value).toBe("Please wait for my notes");
    expect(container.querySelector("textarea")!.disabled).toBe(true);
    expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
    const fresh = { ...data, items: [{ ...data.items[0]!, actionToken: "fresh-action", openToken: "fresh-open" }], running: [{ botName: "Other", doing: "Working" }], receipts: [{ text: "Done" }] };
    await act(async () => { finish({ ...fresh, rev: ++rev }); });
    expect(container.querySelector("textarea")!.value).toBe("Please wait for my notes");
    expect(container.querySelector("textarea")!.disabled).toBe(false);
    expect(button(t("trayPanel.sendReply")).disabled).toBe(false);
    await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-action", "reply", "Please wait for my notes");
  });
  it.each(["request", "previews"])("forgets the draft when %s changes", async reason => {
    await mount(); await click(t("trayPanel.reply"));
    await enter(container.querySelector("textarea")!, "Unsent words");
    data = { ...data, items: [{ ...data.items[0]!, openToken: "refreshed", actionToken: "refreshed-action" }] };
    await act(async () => { change(); });
    expect(container.querySelector("textarea")!.value).toBe("Unsent words");
    const original = data.items[0]!;
    data = { ...data, items: [{ ...original, cardId: "changed", openToken: "fresh", ...(reason === "previews" ? { display: null, actionToken: undefined } : {}) }] };
    await act(async () => { change(); });
    expect(container.querySelector("textarea")).toBeNull();
    if (reason === "previews") {
      expect(container.textContent).not.toContain("Unsent words");
      data = { ...data, items: [{ ...original, cardId: "restored", openToken: "restored" }] };
      await act(async () => { change(); });
    }
    await click(t("trayPanel.reply")); expect(container.querySelector("textarea")!.value).toBe("");
  });
  it("Open works again after a cached panel push renews its single-use token", async () => {
    const used = new Set<string>(); let opens = 0;
    bridge.open = vi.fn(async token => {
      if (used.has(token)) return { ok: false, reason: "unknown" };
      used.add(token); opens++; return { ok: true };
    });
    await mount(); await click(t("trayPanel.open")); await click(t("trayPanel.open"));
    expect(opens).toBe(1); expect(button(t("trayPanel.open")).disabled).toBe(true);
    data = { ...data, items: [{ ...data.items[0]!, openToken: "renewed" }] };
    await act(async () => { change(); });
    expect(button(t("trayPanel.open")).disabled).toBe(false);
    await click(t("trayPanel.open")); await click(t("trayPanel.open"));
    expect(opens).toBe(2); expect(bridge.open).toHaveBeenCalledTimes(2);
    expect([...used]).toEqual(["open", "renewed"]);
  });
  it.each(["reject", "refuse"])("redacts a populated panel after a refresh %s and leaves controls disabled", async failure => {
    data.running = [{ botName: "Private bot", doing: "Private work" }];
    data.receipts = [{ text: "Private receipt" }];
    await mount(); await click(t("trayPanel.reply"));
    await enter(container.querySelector("textarea")!, "Private reply");
    await enter(container.querySelector("input")!, "Private Chief draft");
    let resolve!: (value: AttentionResult) => void, reject!: (error: Error) => void;
    bridge.items = vi.fn(() => new Promise<AttentionResult>((yes, no) => { resolve = yes; reject = no; }));
    await act(async () => change());
    expect([...container.querySelectorAll("button")].every(node => node.disabled)).toBe(true);
    await act(async () => {
      if (failure === "reject") reject(new Error("read failed")); else resolve({ ok: false });
    });
    expect(container.querySelector("article")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    // Notify v2 item 4 problem state: no Chief field at all (its draft is gone, checked again after recovery below).
    expect(container.querySelector("input")).toBeNull();
    for (const privateText of ["cat notes.txt", "Private bot", "Private work", "Private receipt", "Private reply", "Private Chief draft"])
      expect(container.textContent).not.toContain(privateText);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("trayPanel.loadError"));
    // Every effect control stays disabled; the one enabled control is Try again, which only reads.
    const retry = button(t("gatewayBusy.tryAgain"));
    await act(async () => { for (const control of container.querySelectorAll("button")) if (control !== retry) { expect(control.disabled).toBe(true); control.click(); } });
    expect(bridge.act).not.toHaveBeenCalled(); expect(bridge.open).not.toHaveBeenCalled();
    expect(bridge.sendToChief).not.toHaveBeenCalled(); expect(bridge.pauseAutomations).not.toHaveBeenCalled();
    bridge.items = vi.fn(async () => ({ ...data, rev: ++rev }));
    await act(async () => change()); await click(t("trayPanel.reply"));
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(container.querySelector("input")!.value).toBe("");
  });
  it("one draft to the Chief keeps one send id until it is edited or sent", async () => {
    const ids: string[] = [], answers: AttentionResult[] = [{ ok: false, reason: "delivery-unknown" }, { ok: false, reason: "arrived" }, { ok: true }, { ok: true }];
    bridge.sendToChief = vi.fn(async (_text, id) => { ids.push(id); return answers[ids.length - 1]!; });
    const input = () => container.querySelector("input")!, alert = () => container.querySelector('[role="alert"]')?.textContent;
    await mount(); await enter(input(), "yes"); await click(t("trayPanel.send"));
    expect(alert()).toBe(t("send.checkFailed"));
    await click(t("trayPanel.send"));
    expect(alert()).toBe(`${t("ux.l4b.submittedFailed")} ${t("ux.l4b.missing")}`); expect(input().value).toBe("yes");
    await enter(input(), "yes."); await click(t("trayPanel.send")); expect(input().value).toBe("");
    await enter(input(), "yes."); await click(t("trayPanel.send"));
    expect(ids).toHaveLength(4); expect(ids[1]).toBe(ids[0]); expect(new Set(ids).size).toBe(3);
  });
  it.each([["taken-back", "Taken back. Anything already done stays done."], ["held", "This message is on hold or was taken back. Open the chat to see it."], ["gone", "The bot or chat this was for no longer exists. Your words are still here."]])("a send answered %s says so and keeps the words", async (reason, words) => {
    bridge.sendToChief = vi.fn(async () => ({ ok: false, reason }));
    await mount(); await enter(container.querySelector("input")!, "yes"); await click(t("trayPanel.send"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(words);
    expect(container.querySelector("input")!.value).toBe("yes");
  });
  it("Chief send, Open Murage and Pause use only their bridge methods; Escape does nothing", async () => {
    await mount(); await enter(container.querySelector("input")!, " hello "); await click(t("trayPanel.send"));
    expect(bridge.sendToChief).toHaveBeenCalledTimes(1); expect(bridge.sendToChief).toHaveBeenCalledWith("hello", expect.any(String)); expect(bridge.sendToPinned).not.toHaveBeenCalled();
    await click(t("trayPanel.openMurage")); expect(bridge.open).toHaveBeenCalledWith("app");
    await click(t("trayPanel.pause")); expect(bridge.pauseAutomations).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(t("trayPanel.paused"));
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); expect(close).not.toHaveBeenCalled(); close.mockRestore();
  });
  it("T1d keeps a typed reply when a push lands during a pending read that comes back superseded", async () => {
    await mount(); await click(t("trayPanel.reply"));
    await enter(container.querySelector("textarea")!, "Please wait for my notes");
    const fresh = { ...data, items: [{ ...data.items[0]!, actionToken: "fresh-action", openToken: "fresh-open" }] };

    let finish1!: (value: AttentionResult | AttentionItems) => void, finish2!: (value: AttentionResult | AttentionItems) => void;
    const reads = vi.fn().mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish1 = resolve; }))
      .mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish2 = resolve; }))
      .mockImplementation(async () => ({ ...fresh, rev: ++rev }));
    bridge.items = reads as unknown as AttentionWindowBridge["items"];
    await act(async () => { change(); }); await act(async () => { change(); });
    await act(async () => { finish1({ ok: false, reason: "superseded" }); });
    expect(container.querySelector("textarea")?.value).toBe("Please wait for my notes");
    expect(container.querySelector("textarea")!.disabled).toBe(true); expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
    await act(async () => { finish2({ ...fresh, rev: ++rev }); });
    expect(container.querySelector("textarea")!.disabled).toBe(false); expect(button(t("trayPanel.sendReply")).disabled).toBe(false);
    await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-action", "reply", "Please wait for my notes");
  });
});

/** N04 (MAIN-RULING :22397): the real main composition serves a registered panel window over the gated IPC handlers; the rendered
 * panel reads it through a bridge that calls those handlers, as the preload does. 0 cards: the waiting row is not a card (sign-in). */
// Main's modules load through Node as Electron loads them (the jsdom transform would rewrite their import.meta.url preload paths).
const { createAttentionSurfaces } = createRequire(import.meta.url)("../../electron/attention-surfaces.mjs");
function realPanel(needsYou: number, { readLocal }: { readLocal?: (route: string) => Promise<unknown> } = {}) {
  const url = "file:///app/ui/src/tray-panel/index.html", handlers = new Map<string, (...args: unknown[]) => unknown>();
  const needsYouOpened: number[] = [], opened: string[] = [];
  const surfaces = createAttentionSurfaces({
    electron: { BrowserWindow: class { constructor() { throw new Error("no window expected"); } static getAllWindows() { return []; } },
      screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 800, height: 600 } }), on() {}, removeListener() {} } },
    ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) }, platform: "linux",
    tray: { getBounds: () => ({ x: 0, y: 0, width: 16, height: 16 }) },
    actions: { mint: () => "t".repeat(32), invalidateSurface: () => {}, act: async () => ({ ok: true }) },
    prefs: () => notifySurfaceDefaults("new", "linux"), capabilities: () => ({ session: "x11", surfaces: {} }), presence: () => ({}), presenceWatch: () => () => {},
    transportFor: () => null,
    readLocal: readLocal ?? (async (route: string) => route === "/api/desktop/attention" ? { epoch: "E1", open: [] } : { needsYou, items: [], working: [], bots: [] }),
    readPreviews: async () => true, openApp: async () => { opened.push("app"); }, openTarget: () => {}, openNeedsYou: async () => { needsYouOpened.push(1); },
    sendToBot: async () => ({ ok: true }), pauseAutomations: async () => ({ ok: true }), loadUrlFor: () => url, log: () => {} });
  surfaces.gate.register(7, "popover");
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: { id: 7 }, senderFrame: { url, parent: null } }, ...args) as Promise<AttentionResult>;
  window.attentionWindow = { items: () => call("attention-window:items") as Promise<AttentionItems>, open: token => call("attention-window:open", token),
    act: (token, action, text) => call("attention-window:act", token, action, text), sendToChief: (text, sendId) => call("attention-window:send-to-chief", text, sendId),
    pauseAutomations: () => call("attention-window:pause-automations"), sendToPinned: async () => ({ ok: false }),
    onChange: callback => { change = callback; return () => {}; } };
  return { needsYouOpened, opened };
}

describe("N04 panel Needs you section follows the badge count", () => {
  const needsSection = () => container.querySelector("section")!;
  it("count 1 with no card: says a request is waiting and its button opens the Needs you page by the host's token", async () => {
    const real = realPanel(1);
    await mount();
    expect(needsSection().textContent).toContain(t("trayPanel.requestWaiting"));
    expect(needsSection().textContent).not.toContain(t("trayPanel.noRequests"));
    await click(t("badgeSurfaces.openNeedsYou"));
    expect(real.needsYouOpened).toEqual([1]);
    expect(real.opened).toEqual([]);
  });
  it("count 0: still says nothing needs you and offers no Needs you button", async () => {
    const real = realPanel(0);
    await mount();
    // Notify v2 item 4: nothing waiting is one heading in the Today page's words.
    expect(needsSection().textContent).toBe(t("ux.l2a.today.needs.none"));
    expect(button(t("badgeSurfaces.openNeedsYou"))).toBeUndefined();
    expect(real.needsYouOpened).toEqual([]);
  });
});

// MAIN-RULING r195 (4): in the menu bar popover a request card must not push the bottom buttons off the panel. The window fits its
// content up to main's cap (Notify v2 item 4); past it only the sections may scroll. jsdom does no layout, so this applies the
// panel's real stylesheet and checks the computed styles: the panel body never grows past the window and never scrolls (a flex
// column that clips), the sections scroll in their own region, and the Chief box and buttons are outside that region.
describe("r195 (4) the popover keeps its buttons on the panel", () => {
  it("scrolls a long request inside the sections and pins the Chief box and the bottom buttons", async () => {
    const { readFileSync } = await import("node:fs");
    const style = document.createElement("style");
    style.textContent = readFileSync("src/attention-ui/attention-panel.css", "utf8");
    document.head.append(style);
    try {
      data.items[0] = { ...data.items[0]!, display: { botName: "Chief", title: "Read notes", willRun: Array.from({ length: 80 }, (_, n) => `cat notes-${n}.txt`).join("\n") } };
      await mount();
      const main = container.querySelector<HTMLElement>("main.attention-panel")!;
      const panel = main.querySelector<HTMLElement>(".attention-panel-body") ?? main;
      const scrollerOf = (node: Element) => {
        for (let at: Element | null = node.parentElement; at && at !== main.parentElement; at = at.parentElement) {
          if (at === panel || at === main) continue;
          if (["auto", "scroll"].includes(getComputedStyle(at).overflowY)) return at;
        }
        return null;
      };
      expect(getComputedStyle(panel).display).toBe("flex");
      expect(getComputedStyle(panel).flexDirection).toBe("column");
      expect(getComputedStyle(panel).overflowY).toBe("hidden");
      if (panel !== main) expect(getComputedStyle(panel).maxHeight, "the body stops at the window").toBe("100%");
      const scroll = scrollerOf(container.querySelector("pre")!);
      expect(scroll, "the request card scrolls inside its own region").not.toBeNull();
      expect(scroll!.parentElement).toBe(panel);
      expect(["0", "0px"]).toContain(getComputedStyle(scroll!).minHeight);
      for (const label of [t("trayPanel.openMurage"), t("trayPanel.pause"), t("trayPanel.send")]) {
        const node = button(label);
        expect(scroll!.contains(node), label).toBe(false);
        expect(scrollerOf(node), label).toBeNull();
        const block = [...panel.children].find(child => child.contains(node))! as HTMLElement;
        expect(getComputedStyle(block).flexShrink, label).toBe("0");
      }
    } finally { style.remove(); }
  });
});

// MAIN-RULING r197 item 12: the shortcut opens the panel with focus on the first request (its section), never on Allow.
describe("r197 item 12 the shortcut-opened panel focuses the first request", () => {
  it("puts focus on the Needs you section when the window gains focus, and never moves focus the owner already placed", async () => {
    await mount();
    const section = container.querySelector("section")!;
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(document.activeElement).toBe(section);
    expect(section.contains(container.querySelector("pre"))).toBe(true);
    expect(document.activeElement).not.toBe(button(t("trayPanel.allow")));
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    input.disabled = false; input.focus();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(document.activeElement).toBe(input);
  });
  it("cold open: the window has focus before the first read answers, and the request takes it once drawn", async () => {
    let answer!: () => void;
    bridge.items = vi.fn(() => new Promise<AttentionItems>(resolve => { answer = () => resolve({ ...data, rev: ++rev }); }));
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      await mount();
      (document.activeElement as HTMLElement | null)?.blur();
      await act(async () => { window.dispatchEvent(new Event("focus")); }); // tray-panel.mjs focuses the window when the page has loaded
      await act(async () => { answer(); });
      const section = container.querySelector("pre")!.closest("section")!;
      expect(document.activeElement).toBe(section);
    } finally { focused.mockRestore(); }
  });
});

/** Notify v2 item 4 (MAIN-RULING r196, /tmp/sb3/notify-v2 DESIGN "6 Menu bar popover"): only non-empty sections are drawn,
 * nothing waiting is one heading, a read main cannot make is one problem line with Open Murage and Try again, and the window
 * is told the content height so it fits it. */
describe("Notify v2 item 4: the quick panel says only what it has", () => {
  const headings = () => [...container.querySelectorAll("h2")].map(node => node.textContent);
  it("idle: one Nothing needs you heading, no empty Running or receipts headings, no filler lines", async () => {
    data = { ...data, items: [], running: [], receipts: [] };
    await mount();
    expect(headings()).toEqual([t("ux.l2a.today.needs.none")]);
    expect(container.textContent).not.toContain(t("trayPanel.empty"));
    expect(button(t("trayPanel.openMurage")).disabled).toBe(false);
    expect(container.querySelector("input")).not.toBeNull();
  });
  it("draws Running when bots work and receipts only when there are some", async () => {
    data = { ...data, running: [{ botName: "Scout", doing: "Searching the web" }], receipts: [] };
    await mount();
    expect(headings()).toEqual([t("trayPanel.needsYou"), t("trayPanel.running")]);
    data = { ...data, items: [], running: [], receipts: [{ text: "Max finished: Weekly report" }] };
    await act(async () => { change(); });
    expect(headings()).toEqual([t("ux.l2a.today.needs.none"), t("trayPanel.receipts")]);
  });
  it("problem: main cannot read; one line, Open Murage opens the app by main's token, Try again reads again and recovers", async () => {
    let down = true;
    const real = realPanel(0, { readLocal: async route => {
      if (down) throw new Error("engine restarting");
      return route === "/api/desktop/attention" ? { epoch: "E1", open: [] } : { needsYou: 0, items: [], working: [], bots: [] };
    } });
    await mount();
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("trayPanel.loadError"));
    expect(headings()).toEqual([]);
    expect(button(t("trayPanel.openMurage")).disabled).toBe(false);
    await click(t("trayPanel.openMurage"));
    expect(real.opened).toEqual(["app"]);
    down = false;
    await click(t("gatewayBusy.tryAgain"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(headings()).toEqual([t("ux.l2a.today.needs.none")]);
  });
  it("problem from main forgets a typed Chief draft: recovery does not bring it back (real composition)", async () => {
    let down = false;
    const tray = { needsYou: 0, items: [], working: [], bots: [{ id: "chief-bot", name: "Chief", chief: true }] };
    realPanel(0, { readLocal: async route => {
      if (down) throw new Error("engine restarting");
      return route === "/api/desktop/attention" ? { epoch: "E1", open: [] } : tray;
    } });
    await mount();
    await enter(container.querySelector("input")!, "Private Chief draft");
    down = true; await act(async () => { change(); });
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("trayPanel.loadError"));
    expect(container.textContent).not.toContain("Private Chief draft");
    down = false; await click(t("gatewayBusy.tryAgain"));
    expect(container.querySelector("input")!.value).toBe("");
  });
  it("tells main the content height once it has something to say", async () => {
    const fitHeight = vi.fn(async () => ({ ok: true }));
    bridge.fitHeight = fitHeight;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains("attention-panel-body") ? 239.5 : 0 } as DOMRect;
    });
    try {
      await mount();
      expect(fitHeight).toHaveBeenCalledWith(240);
    } finally { rect.mockRestore(); }
  });
  it("r195 (4): once the sections scroll, the height told to main still counts what they hide, so the window can grow back", async () => {
    const fitHeight = vi.fn(async () => ({ ok: true }));
    bridge.fitHeight = fitHeight;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains("attention-panel-body") ? 300 : 0 } as DOMRect;
    });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("attention-panel-scroll") ? 700 : 0;
    });
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("attention-panel-scroll") ? 200 : 0;
    });
    try {
      await mount();
      expect(fitHeight).toHaveBeenLastCalledWith(800);
    } finally { rect.mockRestore(); scrollHeight.mockRestore(); clientHeight.mockRestore(); }
  });
});

it("pointer guard rearms when the cached tray appears with the same card", async () => {
  let show: (open: boolean) => void = () => {};
  bridge.onPanelState = cb => { show = cb; return () => {}; };
  let clock = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  try {
    await mount();
    clock = 1000;
    await act(async () => show(true));
    await act(async () => { button(t("trayPanel.allow")).dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, detail: 1,
    })); });
    expect(bridge.act).not.toHaveBeenCalled();
    await click(t("trayPanel.allow"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("action", "allow", undefined);
  } finally { now.mockRestore(); }
});
