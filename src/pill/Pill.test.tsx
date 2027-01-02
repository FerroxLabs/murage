// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { AttentionItems, AttentionResult, AttentionWindowBridge } from "../attention-ui/bridge";
import { Pill } from "./Pill";

let root: Root, container: HTMLDivElement, change: () => void;
let bridge: AttentionWindowBridge, data: AttentionItems, rev = 0;
// Accessible name: the text, or aria-label for an icon button (the home pill's Dictate and Call).
const button = (label: string) => [...container.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label)!;
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
const mount = async () => { await act(async () => { root.render(<Pill />); }); };
const push = async () => { await act(async () => { change(); }); };
// S8R rev 2.2 rig: focus requests ("focus" and "fresh-focus" tokens), one act and one Open("open") can be held open as queues of
// deferreds, released (resolved or rejected) in any order; `outside` is something else that can take focus.
type Held = { token: string; resolve: (result: AttentionResult) => void; reject: (error: unknown) => void };
let holdFocus = false, holdAct = false, holdOpen = false, outside: HTMLInputElement | null = null;
let heldFocus: Held[] = [], heldAct: Held[] = [], heldOpen: Held[] = [];
const hold = (queue: Held[], token: string) => new Promise<AttentionResult>((resolve, reject) => { queue.push({ token, resolve, reject }); });
const releaseFocus = (result: AttentionResult, at = 0) => heldFocus.splice(at, 1)[0]!.resolve(result);
const rejectFocus = (at = 0) => heldFocus.splice(at, 1)[0]!.reject(new Error("focus failed"));
const reply = () => button(t("trayPanel.reply"));
const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? null;
let hasFocusSpy: { mockRestore: () => void } | null = null;
const stubHasFocus = (value: boolean) => { hasFocusSpy?.mockRestore(); hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(value); };
const addOutside = () => { outside = document.createElement("input"); document.body.append(outside); return outside; };
const area = () => container.querySelector("textarea")!;
const refocusButton = async (btn: HTMLButtonElement) => {
  let fired = 0; const count = () => { fired++; };
  btn.addEventListener("focusin", count);
  await act(async () => { btn.blur(); btn.focus(); });
  btn.removeEventListener("focusin", count);
  expect(fired).toBeGreaterThanOrEqual(1);
};
const startRefresh = async (map?: (item: AttentionItems["items"][number]) => AttentionItems["items"][number]) => {
  let finish!: (value: AttentionItems) => void;
  vi.mocked(bridge.items).mockImplementationOnce(() => new Promise<AttentionItems>(resolve => { finish = resolve; }));
  await push();
  return async () => { await act(async () => finish({ ...data, rev: ++rev,
    items: data.items.map(item => { const next = { ...item, actionToken: "fresh-action", openToken: "fresh-open", replyFocusToken: "fresh-focus" }; return map ? map(next) : next; }) })); };
};
const refreshWhileTyping = async () => {
  const input = area();
  expect(document.activeElement).toBe(input);
  let related: EventTarget | null | undefined;
  const recordBlur = (event: FocusEvent) => { related = event.relatedTarget; };
  input.addEventListener("focusout", recordBlur, { once: true });
  try {
    const finish = await startRefresh();
    expect(input.disabled).toBe(true);
    // Model Chromium's blur on disable when the DOM fixture has not emitted it.
    await act(async () => {
      if (document.activeElement === input) {
        input.disabled = false; input.blur(); input.disabled = true;
      }
      if (related === undefined) input.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    });
    expect(document.activeElement).not.toBe(input);
    expect(related).toBeNull();
    return finish;
  } finally { input.removeEventListener("focusout", recordBlur); }
};
const restoreDraft = async (value = "Draft survives") => {
  data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
  await mount(); await click(t("trayPanel.reply")); await enter(value);
  data = { ...data, pill: { ...data.pill!, state: "collapsed" } }; await push();
  data = { ...data, pill: { ...data.pill!, state: "expanded" } }; await push();
  expect(area().value).toBe(value);
};
const enter = async (value: string) => {
  await act(async () => {
    const input = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); await setLocale("en");
  rev = 0; holdFocus = holdAct = holdOpen = false; heldFocus = []; heldAct = []; heldOpen = [];
  data = { ok: true, rev: 0, items: [{ cardId: "card", display: { botName: "Chief", title: "Read notes", willRun: "cat notes.txt\ncat details.txt" }, level: "quick", openToken: "open", actionToken: "action" }],
    openToken: "app", running: [], receipts: [], chief: null, pill: { state: "collapsed", count: 1, toggleToken: "toggle" } };
  bridge = { items: vi.fn(async () => ({ ...data, rev: ++rev })), act: vi.fn(async () => holdAct ? hold(heldAct, "act") : { ok: true }),
    open: vi.fn(async token => {
      if (holdFocus && (token === "focus" || token === "fresh-focus")) return hold(heldFocus, token);
      if (holdOpen && token === "open") return hold(heldOpen, token);
      if (token === "toggle") {
        data = { ...data, pill: { ...data.pill!, state: data.pill!.state === "collapsed" ? "expanded" : "collapsed" } };
        change();
      }
      return { ok: true };
    }), onChange: vi.fn(cb => { change = cb; return vi.fn(); }),
    sendToChief: vi.fn(async () => ({ ok: true })), sendToPinned: vi.fn(async () => ({ ok: true })), pauseAutomations: vi.fn(async () => ({ ok: true })) };
  window.attentionWindow = bridge; container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); delete window.attentionWindow;
  outside?.remove(); outside = null; hasFocusSpy?.mockRestore(); hasFocusSpy = null; holdFocus = holdAct = holdOpen = false;
});

describe("pill", () => {
  it("uses the idle Chief's photo and falls back to her initial if the image is unavailable", async () => {
    const photo = "data:image/png;base64,AAAA";
    data.pill!.state = "home";
    data.home = { dictateToken: "dictate", callToken: "call", chatToken: "chat" };
    data.chief = { name: "Chief", photo };
    await mount();
    const portrait = container.querySelector(".pill-avatar img")!;
    expect(portrait.getAttribute("src")).toBe(photo);
    expect(portrait.getAttribute("alt")).toBe("");
    await act(async () => portrait.dispatchEvent(new Event("error")));
    expect(container.querySelector(".pill-avatar")?.textContent).toBe("C");
    data = { ...data, chief: { name: "Chief" } }; await push();
    expect(container.querySelector(".pill-avatar img")).toBeNull();
    expect(container.querySelector(".pill-avatar")?.textContent).toBe("C");
  });

  it("starts collapsed with bot and count, expands via its capability and reuses the full attention card", async () => {
    await mount(); expect(container.querySelector("main")!.dataset.state).toBe("collapsed");
    // v2 item 6: "Chief needs you" with the count chip (was "Chief · 1").
    expect(container.querySelector(".pill-label")?.textContent).toBe("Chief needs you");
    expect(container.querySelector(".pill-count")?.textContent).toBe("1");
    expect(container.querySelector("article")).toBeNull();
    await act(async () => { container.querySelector<HTMLButtonElement>(".pill-capsule")!.click(); });
    expect(bridge.open).toHaveBeenCalledWith("toggle");
    expect(container.querySelector("main")!.dataset.state).toBe("expanded");
    expect(container.querySelector("pre")!.textContent).toBe("cat notes.txt\ncat details.txt");
    expect(button(t("trayPanel.allow"))).toBeDefined(); expect(button(t("pill.open"))).toBeDefined();
    expect(container.querySelector("[aria-expanded]")!.getAttribute("aria-expanded")).toBe("true");
  });
  it("preserves oldest-first host order in the stack and makes Chief questions Open only", async () => {
    data.pill = { ...data.pill!, state: "stacked", count: 2 };
    data.items = [{ cardId: "question-card", display: { botName: "Chief", title: "Which folder?", willRun: "Choose in Murage" }, level: "", openToken: "question" }, data.items[0]!];
    await mount(); const cards = [...container.querySelectorAll("article")];
    expect(cards.map(card => card.querySelector("h3")!.textContent)).toEqual(["Which folder?", "Read notes"]);
    expect([...cards[0]!.querySelectorAll("button")].map(node => node.textContent)).toEqual([t("pill.open")]);
    await act(async () => { cards[0]!.querySelector("button")!.click(); });
    expect(bridge.open).toHaveBeenCalledWith("question"); expect(bridge.act).not.toHaveBeenCalled();
    expect(bridge.sendToChief).not.toHaveBeenCalled(); expect(bridge.sendToPinned).not.toHaveBeenCalled(); expect(bridge.pauseAutomations).not.toHaveBeenCalled();
  });
  it.each(["allow", "deny"] as const)("%s sends one answer across repeat clicks and displays a refusal", async action => {
    data.pill!.state = "expanded";
    let finish!: (result: AttentionResult) => void;
    bridge.act = vi.fn(() => new Promise<AttentionResult>(resolve => { finish = resolve; }));
    await mount();
    await act(async () => { button(t(`trayPanel.${action}`)).click(); button(t(`trayPanel.${action}`)).click(); });
    expect(bridge.act).toHaveBeenCalledTimes(1); expect(bridge.act).toHaveBeenCalledWith("action", action, undefined);
    await act(async () => { finish({ ok: false, reason: "locked" }); });
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("trayPanel.refusedLocked"));
    expect(button(t("trayPanel.allow")).disabled).toBe(true); expect(button(t("trayPanel.deny")).disabled).toBe(true);
  });
  it("Reply defaults to Open in Murage, without typing or an answer", async () => {
    data.pill!.state = "expanded"; await mount(); await click(t("trayPanel.reply"));
    expect(bridge.open).toHaveBeenCalledTimes(1); expect(bridge.open).toHaveBeenCalledWith("open");
    expect(bridge.act).not.toHaveBeenCalled(); expect(container.querySelector("textarea")).toBeNull();
  });
  it("opt-in Reply requests one-use focus first, requires text, and sends cleaned words", async () => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply"));
    expect(bridge.open).toHaveBeenCalledWith("focus"); expect(bridge.act).not.toHaveBeenCalled();
    expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
    await enter("  Please\nwait  "); await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledTimes(1); expect(bridge.act).toHaveBeenCalledWith("action", "reply", "Please\nwait");
  });
  it("a refused focus request falls back to Open in Murage", async () => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    bridge.open = vi.fn(async token => ({ ok: token !== "focus" }));
    await mount(); await click(t("trayPanel.reply"));
    expect(vi.mocked(bridge.open).mock.calls.map(call => call[0])).toEqual(["focus", "open"]);
    expect(container.querySelector("textarea")).toBeNull(); expect(bridge.act).not.toHaveBeenCalled();
  });
  it("keeps a Reply by cardId through stack changes and submits with fresh authority", async () => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    data.receipts = [{ text: "Expiring receipt" }];
    await mount(); await click(t("trayPanel.reply")); await enter("  Keep these words  ");
    const input = container.querySelector("textarea")!;
    let finish!: (value: AttentionItems) => void;
    vi.mocked(bridge.items).mockImplementationOnce(() => new Promise<AttentionItems>(resolve => { finish = resolve; }));
    await push();
    expect(container.querySelector("textarea")).toBe(input);
    expect(input.value).toBe("  Keep these words  ");
    expect([...container.querySelectorAll("button")].every(node => node.disabled)).toBe(true);
    await click(t("trayPanel.sendReply")); await click(t("pill.open"));
    expect(bridge.act).not.toHaveBeenCalled(); expect(bridge.open).toHaveBeenCalledExactlyOnceWith("focus");
    const renewed = { ...data.items[0]!, openToken: "fresh-open", actionToken: "fresh-action", replyFocusToken: "fresh-focus" };
    data = { ...data, items: [{ ...renewed, cardId: "other-card", openToken: "other-open", actionToken: "other-action" }, renewed],
      receipts: [], pill: { ...data.pill!, count: 2, state: "stacked" } };
    await act(async () => finish({ ...data, rev: ++rev }));
    expect(container.querySelector("textarea")).toBe(input);
    expect(container.querySelectorAll("article")[1]!.contains(input)).toBe(true);
    expect(container.textContent).not.toContain("Expiring receipt");
    await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-action", "reply", "Keep these words");
  });
  it.each(["request", "previews"])("forgets the Reply on a %s identity change", async reason => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Private words");
    data = { ...data, items: [{ ...data.items[0]!, actionToken: "renewed-action", openToken: "renewed-open" }] };
    await push(); expect(container.querySelector("textarea")!.value).toBe("Private words");
    const original = data.items[0]!;
    data = { ...data, items: [{ ...original, cardId: "changed", openToken: "changed-open",
      ...(reason === "previews" ? { display: null, actionToken: undefined, replyFocusToken: undefined } : {}) }] };
    await push(); expect(container.querySelector("textarea")).toBeNull();
    data = { ...data, items: [{ ...original, cardId: "restored", openToken: "restored-open" }] };
    await push(); await click(t("trayPanel.reply"));
    expect(container.querySelector("textarea")!.value).toBe("");
  });
  it("renders receipts until main pushes Hidden, then removes all content", async () => {
    data.items = []; data.pill!.state = "finished"; data.receipts = [{ text: "Chief finished in 2 minutes" }];
    await mount(); expect(container.querySelector('[role="status"]')!.textContent).toBe("Chief finished in 2 minutes");
    expect(bridge.items).toHaveBeenCalledTimes(1);
    data = { ...data, receipts: [], pill: { ...data.pill!, count: 0, state: "hidden" } }; await push();
    expect(container.childElementCount).toBe(0); expect(bridge.items).toHaveBeenCalledTimes(2);
  });
  it("uses translated generic copy for hidden previews and receipts", async () => {
    data.items[0] = { cardId: "private-card", display: null, level: "", openToken: "open" }; await mount();
    // v2: previews off shows no name and no face; the count still shows.
    expect(container.querySelector(".pill-label")?.textContent).toBe(t("trayPanel.needsYou"));
    expect(container.querySelector(".pill-count")?.textContent).toBe("1"); expect(container.querySelector(".pill-face")).toBeNull();
    data = { ...data, items: [], receipts: [{ text: "" }], pill: { ...data.pill!, state: "finished" } }; await push();
    expect(container.textContent).toContain(t("pill.finished")); expect(container.textContent).not.toContain("Chief");
  });
  // MAIN-RULING r195 (5): the finished line names the bot and the job instead of "A task has finished.".
  it("r195 (5): the finished line names the bot and the job, the bot alone without a job title, and stays generic with no names", async () => {
    // The leading A is the bot's face, the v2 capsule's initial.
    data = { ...data, items: [], receipts: [{ text: "", bot: "Ada", job: "Weekly report" }], pill: { ...data.pill!, state: "finished" } }; await mount();
    expect(container.querySelector('[role="status"]')!.textContent).toBe("AAda finished: Weekly report");
    data = { ...data, receipts: [{ text: "", bot: "Ada", job: "" }] }; await push();
    expect(container.querySelector('[role="status"]')!.textContent).toBe("AAda finished");
    data = { ...data, receipts: [{ text: "" }] }; await push();
    expect(container.querySelector('[role="status"]')!.textContent).toBe(t("pill.finished"));
  });
  it("coalesces pushed reads, disables retained cards and unsubscribes", async () => {
    const unsubscribe = vi.fn(); bridge.onChange = vi.fn(cb => { change = cb; return unsubscribe; });
    data.pill!.state = "expanded"; await mount();
    let finish!: (value: AttentionItems) => void;
    const oldData = data;
    vi.mocked(bridge.items).mockImplementationOnce(() => new Promise<AttentionItems>(resolve => { finish = resolve; }));
    await act(async () => { change(); change(); }); expect(container.querySelector("article")).not.toBeNull();
    expect([...container.querySelectorAll("button")].every(node => node.disabled)).toBe(true);
    data = { ...data, items: [], pill: { ...data.pill!, state: "hidden", count: 0 } };
    await act(async () => { finish({ ...oldData, rev: ++rev }); });
    expect(container.childElementCount).toBe(0); expect(bridge.items).toHaveBeenCalledTimes(3);
    await act(async () => { root.render(null); }); expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
  it.each(["reject", "refuse"])("read %s removes stale controls and drafts and shows translated recovery copy", async failure => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    data.receipts = [{ text: "Private receipt" }];
    await mount(); await click(t("trayPanel.reply")); await enter("Private reply");
    data = { ...data, items: [{ ...data.items[0]!, actionToken: "renewed-action", openToken: "renewed-open" }] };
    await push(); expect(container.querySelector("textarea")!.value).toBe("Private reply");
    bridge.items = vi.fn(async () => { if (failure === "reject") throw new Error("read failed"); return { ok: false }; }); await push();
    expect(container.querySelector("article")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull(); expect(container.textContent).not.toContain("Private receipt");
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("pill.loadError"));
  });
  it("P1d keeps a Reply in an expanded stack through a superseded read while the re-read is still pending", async () => {
    const second = { ...data.items[0]!, cardId: "card-2", openToken: "open-2", actionToken: "action-2", replyFocusToken: "focus-2" };
    data.items[0]!.replyFocusToken = "focus"; data.items = [data.items[0]!, second];
    data.pill = { ...data.pill!, state: "stacked", count: 2 };
    await mount(); await click(t("trayPanel.reply")); await enter("Keep these words");
    const fresh = { ...data, items: data.items.map(item => ({ ...item, actionToken: `fresh-${item.cardId}`, openToken: `open-${item.cardId}-2`, replyFocusToken: `focus-${item.cardId}-2` })) };

    let finish1!: (value: AttentionResult | AttentionItems) => void, finish2!: (value: AttentionResult | AttentionItems) => void;
    const reads = vi.fn().mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish1 = resolve; }))
      .mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish2 = resolve; }))
      .mockImplementation(async () => ({ ...fresh, rev: ++rev }));
    bridge.items = reads as unknown as AttentionWindowBridge["items"];
    await act(async () => { change(); }); await act(async () => { change(); });
    await act(async () => { finish1({ ok: false, reason: "superseded" }); });
    expect(container.querySelector("textarea")?.value).toBe("Keep these words");
    expect(container.querySelector("textarea")!.disabled).toBe(true); expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
    expect(container.querySelectorAll("article")[0]!.contains(container.querySelector("textarea"))).toBe(true);
    await act(async () => { finish2({ ...fresh, rev: ++rev }); });
    expect(container.querySelector("textarea")!.disabled).toBe(false); expect(button(t("trayPanel.sendReply")).disabled).toBe(false);
    await click(t("trayPanel.sendReply"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-card", "reply", "Keep these words");
  });
  it("P2 restores a Reply when the stack collapses and expands again with the same cardId", async () => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Draft survives");
    data = { ...data, pill: { ...data.pill!, state: "collapsed" } }; await push();
    expect(container.querySelector("textarea")).toBeNull();
    data = { ...data, pill: { ...data.pill!, state: "expanded" } }; await push();
    expect(container.querySelector("textarea")?.value).toBe("Draft survives");
    // Restoration never steals focus; pressing Reply again moves focus into the restored field.
    expect(document.activeElement).not.toBe(container.querySelector("textarea"));
    await click(t("trayPanel.reply"));
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });
  it("P3 keeps words typed while the focus request is pending (the card never writes a stale draft back)", async () => {
    await restoreDraft();
    holdFocus = true; await click(t("trayPanel.reply"));
    await enter("Draft survives, edited");
    await act(async () => releaseFocus({ ok: true }));
    expect(area().value).toBe("Draft survives, edited"); expect(document.activeElement).toBe(area());
    data = { ...data, pill: { ...data.pill!, state: "collapsed" } }; await push();
    data = { ...data, pill: { ...data.pill!, state: "expanded" } }; await push();
    expect(area().value).toBe("Draft survives, edited");
  });
  it("P4a focus moved elsewhere during a refresh stays there after recovery (Chromium blur-on-disable path)", async () => {
    stubHasFocus(true); const other = addOutside();
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words stay");
    const finish = await refreshWhileTyping();
    await act(async () => { other.focus(); });
    await finish();
    expect(document.activeElement).toBe(other); expect(area().value).toBe("Words stay");
  });
  it("P4b a click on a non-focusable area during a refresh is not undone by recovery", async () => {
    stubHasFocus(true);
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words stay");
    await act(async () => { area().focus(); });
    const finish = await refreshWhileTyping();
    await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    await finish();
    expect(document.activeElement).not.toBe(area()); expect(area().value).toBe("Words stay");
  });
  it("P4g guard: a plain refresh recovery gives the field its focus back", async () => {
    stubHasFocus(true);
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words stay");
    const finish = await refreshWhileTyping(); await finish();
    expect(document.activeElement).toBe(area());
  });
  it("P4e guard: blurring to nowhere (not refreshing, window focused) is respected after a refresh", async () => {
    stubHasFocus(true);
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words stay");
    const input = area(); expect(document.activeElement).toBe(input);
    await act(async () => { input.blur(); });
    const finish = await startRefresh(); await finish();
    expect(document.activeElement).not.toBe(area());
  });
  it("P4f switching windows keeps the place in the field across a refresh", async () => {
    stubHasFocus(true);
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words stay");
    const input = area(); expect(document.activeElement).toBe(input);
    stubHasFocus(false);
    await act(async () => { input.blur(); });
    const finish = await startRefresh(); await finish();
    expect(document.activeElement).toBe(area());
  });
  it("P5 focus moved elsewhere during the focus request is not stolen back", async () => {
    stubHasFocus(true); const other = addOutside();
    await restoreDraft();
    holdFocus = true; await click(t("trayPanel.reply"));
    await act(async () => { other.focus(); });
    await act(async () => releaseFocus({ ok: true }));
    expect(document.activeElement).toBe(other); expect(area().value).toBe("Draft survives");
  });
  it("P6 guard: the window handing focus back to the Reply button does not cancel the intent", async () => {
    stubHasFocus(true);
    await restoreDraft();
    holdFocus = true; await click(t("trayPanel.reply"));
    await refocusButton(button(t("trayPanel.reply")) as HTMLButtonElement);
    await act(async () => releaseFocus({ ok: true }));
    expect(document.activeElement).toBe(area());
  });
  // ---- S8R rev 2.2: async continuations own what they write (E1) ----
  const collapse = async () => { data = { ...data, pill: { ...data.pill!, state: "collapsed" } }; await push(); };
  const expand = async () => { data = { ...data, pill: { ...data.pill!, state: "expanded" } }; await push(); };
  const openCalls = () => vi.mocked(bridge.open).mock.calls.map(call => call[0]);
  it("P7 a deferred Reply on an unmounted card writes nothing after a remount", async () => {
    await restoreDraft();
    holdFocus = true; await click(t("trayPanel.reply"));
    expect(heldFocus).toHaveLength(1);
    await collapse(); expect(container.querySelector("textarea")).toBeNull();
    await expand(); expect(area().value).toBe("Draft survives");
    await enter("Edited after remount");
    await act(async () => releaseFocus({ ok: true }));
    expect(area().value).toBe("Edited after remount");
    await collapse(); await expand();
    expect(area().value).toBe("Edited after remount");
  });
  const obsolete = async (failure: "refuse" | "throw") => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus"; holdFocus = true;
    await mount(); await click(t("trayPanel.reply"));                       // A, on "focus"
    const finish = await startRefresh(); await finish();
    await click(t("trayPanel.reply"));                                      // B, on "fresh-focus"
    expect(heldFocus.map(held => held.token)).toEqual(["focus", "fresh-focus"]);
    await act(async () => { if (failure === "throw") rejectFocus(0); else releaseFocus({ ok: false }, 0); });
    expect(openCalls()).toEqual(["focus", "fresh-focus"]); expect(alertText()).toBeNull();
    await act(async () => releaseFocus({ ok: true }, 0));
    expect(container.querySelector("textarea")).not.toBeNull(); expect(document.activeElement).toBe(area());
  };
  it("P8 an obsolete refusal does not clear or replace a newer Reply request", async () => { await obsolete("refuse"); });
  it("P8t an obsolete throw does not clear or replace a newer Reply request", async () => { await obsolete("throw"); });
  it("P8f an owned refusal after a token refresh falls back to the current Open authority", async () => {
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus"; holdFocus = true;
    await mount(); await click(t("trayPanel.reply"));
    const finish = await startRefresh(); await finish();
    await act(async () => releaseFocus({ ok: false }));
    expect(openCalls()).toEqual(["focus", "fresh-open"]); expect(alertText()).toBeNull();
  });
  it("P9 the Reply-typing-off fallback cancels the focus intent", async () => {
    stubHasFocus(true);
    data.pill!.state = "expanded"; data.items[0]!.replyFocusToken = "focus";
    await mount(); await click(t("trayPanel.reply")); await enter("Words");
    expect(document.activeElement).toBe(area());
    const off = await startRefresh(item => ({ ...item, replyFocusToken: undefined })); await off();
    expect(area().value).toBe("Words");
    stubHasFocus(false);
    await act(async () => { area().blur(); });
    const replyBtn = reply() as HTMLButtonElement;
    await act(async () => { replyBtn.focus(); });
    expect(document.activeElement).toBe(replyBtn);
    const refocus = vi.spyOn(area(), "focus");
    await act(async () => { replyBtn.click(); });
    expect(openCalls().at(-1)).toBe("fresh-open");
    expect(document.activeElement).toBe(replyBtn);
    const finish = await startRefresh();
    expect(replyBtn.disabled).toBe(true);
    const focusDuringRefresh = document.activeElement;
    expect([replyBtn, document.body]).toContain(focusDuringRefresh);
    await finish();
    expect(refocus).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(area());
    expect(document.activeElement).toBe(focusDuringRefresh);
    expect(area().value).toBe("Words");
    refocus.mockRestore();
  });
  it("P10 a stale act refusal after a token refresh shows nothing", async () => {
    data.pill!.state = "expanded"; holdAct = true;
    await mount(); await click(t("trayPanel.allow"));
    const finish = await startRefresh(); await finish();
    await act(async () => heldAct.shift()!.resolve({ ok: false, reason: "card" }));
    expect(alertText()).toBeNull(); expect(button(t("trayPanel.allow")).disabled).toBe(false);
  });
  it("P11 a stale Open refusal after a token refresh shows nothing", async () => {
    data.pill!.state = "expanded"; holdOpen = true;
    await mount(); await click(t("pill.open"));
    const finish = await startRefresh(); await finish();
    await act(async () => heldOpen.shift()!.resolve({ ok: false, reason: "card" }));
    expect(alertText()).toBeNull(); expect(button(t("pill.open")).disabled).toBe(false);
  });
  it("P12 guard: a successful act still clears the draft and refreshes after the pill collapsed", async () => {
    await restoreDraft(); holdAct = true;
    await click(t("trayPanel.sendReply"));
    await collapse(); const reads = vi.mocked(bridge.items).mock.calls.length;
    await act(async () => heldAct.shift()!.resolve({ ok: true }));
    expect(vi.mocked(bridge.items).mock.calls.length).toBe(reads + 1);
    await expand(); expect(container.querySelector("textarea")).toBeNull();
  });
});

// N12 (ledger 1026; ASTRA e1f4090e80 High: no witness clicked the new buttons): the home pill's own Dictate and Call buttons
// hand main their one-use capability on the gated Open channel, and nothing else.
it("N12: the home pill shows the Chief with Dictate and Call; each button opens its own capability once", async () => {
  data = { ...data, items: [], chief: { name: "Sable" }, pill: { state: "home", count: 0, toggleToken: "toggle" }, home: { dictateToken: "home-dictate", callToken: "home-call", chatToken: "home-chat" } };
  await mount();
  expect(container.textContent).toContain("Sable");
  expect(button(t("pill.dictate"))?.disabled).toBe(false);
  await click(t("pill.dictate"));
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith("home-dictate");
  expect(button(t("pill.call"))?.disabled).toBe(false);
  await click(t("pill.call"));
  expect(vi.mocked(bridge.open).mock.calls.map(call => call[0])).toEqual(["home-dictate", "home-call"]);
  expect(button(t("pill.chat"))?.disabled).toBe(false);
  await click(t("pill.chat"));
  expect(vi.mocked(bridge.open).mock.calls.at(-1)).toEqual(["home-chat"]);
});

// r170 F8 (Sean pre-test: the idle pill read as bare text, "Ember / Dictate to your Chief / Call your Chief", clipped in its
// 280x72 window): the home pill is the mock-up's capsule (_small NOTIFY-PROTOTYPE-1209): the chief's avatar and name, then
// a mic and a phone icon button. Their names stay "Dictate to your Chief" / "Call your Chief" for screen readers and as
// tooltips; the long labels are never painted as text.
it("r170: the home pill is the chief's avatar and name with mic and phone icon buttons, not bare text", async () => {
  data = { ...data, items: [], chief: { name: "Ember" }, pill: { state: "home", count: 0, toggleToken: "toggle" }, home: { dictateToken: "home-dictate", callToken: "home-call", chatToken: "home-chat" } };
  await mount();
  const home = container.querySelector(".pill-home")!;
  expect(home.querySelector(".pill-avatar")?.textContent).toBe("E");
  expect(home.querySelector(".pill-avatar")?.getAttribute("aria-hidden")).toBe("true");
  expect(home.querySelector(".pill-chief")?.textContent).toBe("Ember");
  const voice = [...home.querySelectorAll("button")];
  expect(voice.map(node => [node.getAttribute("aria-label"), node.getAttribute("title"), node.textContent])).toEqual([
    [t("pill.dictate"), t("pill.dictate"), ""], [t("pill.call"), t("pill.call"), ""], [t("pill.chat"), t("pill.chat"), ""]]);
  expect(voice.map(node => node.querySelector("svg")?.getAttribute("aria-hidden"))).toEqual(["true", "true", "true"]);
  expect(container.textContent).toBe("EEmber");
});

// r170 (OPUS review Medium): a refused Dictate or Call shows its message inside the capsule, in the name's place, with the
// mic and phone still there; under the capsule it fell outside the 72 px window and could not be scrolled to.
it("r170: a refused home Dictate shows the refusal inside the capsule, in place of the name", async () => {
  data = { ...data, items: [], chief: { name: "Ember" }, pill: { state: "home", count: 0, toggleToken: "toggle" }, home: { dictateToken: "home-dictate", callToken: "home-call", chatToken: "home-chat" } };
  vi.mocked(bridge.open).mockResolvedValueOnce({ ok: false, reason: "locked" });
  await mount(); await click(t("pill.dictate"));
  const alerts = [...container.querySelectorAll('[role="alert"]')];
  expect(alerts.map(node => [node.closest(".pill-home") !== null, node.textContent])).toEqual([[true, t("trayPanel.refusedLocked")]]);
  expect(container.querySelector(".pill-avatar")).toBeNull();
  expect([...container.querySelectorAll(".pill-home button")].map(node => node.getAttribute("aria-label"))).toEqual([t("pill.dictate"), t("pill.call"), t("pill.chat")]);
});

// Notify me v2 item 6 (MAIN r197): the pill's states. One bot: "Aria needs you" + count chip; several: faces (up to 3),
// "Aria, Max and 1 more" and the total; 99+ past 99; the finished line names the bot for its 6 s.
describe("v2 pill states", () => {
  const card = (cardId: string, botName: string) => ({ cardId, display: { botName, title: `${botName} task`, willRun: "echo" }, level: "quick", openToken: `open-${cardId}` });
  const capsule = () => ({ label: container.querySelector(".pill-label")?.textContent, count: container.querySelector(".pill-count")?.textContent ?? null,
    faces: [...container.querySelectorAll(".pill-capsule .pill-face")].map(node => node.textContent) });
  it("names one bot, several bots and the total, and caps the chip at 99+", async () => {
    data = { ...data, items: [card("a", "Aria")], pill: { ...data.pill!, count: 1 } }; await mount();
    expect(capsule()).toEqual({ label: "Aria needs you", count: "1", faces: ["A"] });
    data = { ...data, items: [card("a", "Aria"), card("b", "Aria")], pill: { ...data.pill!, count: 2 } }; await push();
    expect(capsule()).toEqual({ label: "Aria needs you", count: "2", faces: ["A"] });
    data = { ...data, items: [card("a", "Aria"), card("b", "Max")], pill: { ...data.pill!, count: 2 } }; await push();
    expect(capsule()).toEqual({ label: "Aria and Max", count: "2", faces: ["A", "M"] });
    data = { ...data, items: [card("a", "Aria"), card("b", "Max"), card("c", "Aria"), card("d", "Scout"), card("e", "Nova")], pill: { ...data.pill!, count: 120 } }; await push();
    expect(capsule()).toEqual({ label: "Aria, Max and 2 more", count: "99+", faces: ["A", "M", "S"] });
  });
  it("shows Collapse instead of the chip when open", async () => {
    data = { ...data, items: [card("a", "Aria")], pill: { ...data.pill!, state: "expanded", count: 1 } }; await mount();
    expect(container.querySelector(".pill-count")).toBeNull(); expect(container.querySelector(".pill-capsule")!.textContent).toContain(t("pill.collapse"));
  });
  it("names who finished, and keeps the generic line without a name", async () => {
    data = { ...data, items: [], receipts: [{ text: "", bot: "Max", job: "" }], pill: { ...data.pill!, state: "finished", count: 0 } }; await mount();
    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("MMax finished"); expect(status.querySelector(".pill-face")!.textContent).toBe("M");
    expect(status.querySelector("svg")).not.toBeNull();
    data = { ...data, receipts: [{ text: "" }] }; await push();
    expect(container.querySelector('[role="status"]')!.textContent).toBe(t("pill.finished")); expect(container.querySelector(".pill-face")).toBeNull();
  });
  // DESIGN "Click: opens to 380 wide, fits content": open, the page reports its content height (jsdom has no layout, so the body's
  // box is stubbed); collapsed it never asks main to resize, and each open reports again.
  it("open, reports its content height so main fits the window; collapsed, never", async () => {
    const fitHeight = vi.fn(async () => ({ ok: true }) as AttentionResult); bridge.fitHeight = fitHeight;
    const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains("pill-body") ? 212.4 : 0 } as DOMRect;
    });
    try {
      data = { ...data, items: [card("a", "Aria")], pill: { ...data.pill!, count: 1 } }; await mount();
      expect(fitHeight).not.toHaveBeenCalled();
      const toggle = async () => { await act(async () => { container.querySelector<HTMLButtonElement>(".pill-capsule")!.click(); }); };
      await toggle();
      expect(container.querySelector("main")!.dataset.state).toBe("expanded");
      expect(fitHeight).toHaveBeenCalledExactlyOnceWith(213);
      await toggle(); expect(container.querySelector("main")!.dataset.state).toBe("collapsed"); expect(fitHeight).toHaveBeenCalledTimes(1);
      await toggle(); expect(fitHeight).toHaveBeenCalledTimes(2);
    } finally { box.mockRestore(); }
  });
  it("follows the window skin when the OS changes appearance", async () => {
    await mount();
    try {
      for (const skin of ["light", "dark"]) {
        document.documentElement.dataset.skin = skin;
        expect(container.querySelector("main")!.closest<HTMLElement>("[data-skin]")?.dataset.skin).toBe(skin);
      }
    } finally { delete document.documentElement.dataset.skin; }
  });
  it("keeps decisions separate when the pill shows several requests", async () => {
    const first = { ...card("a", "Aria"), actionToken: "first" };
    const second = { ...card("b", "Sam"), actionToken: "second" };
    data = { ...data, items: [first, second], pill: { ...data.pill!, state: "stacked", count: 2 } };
    await mount();
    expect(container.querySelector(".attention-primary")).toBeNull();
    const request = [...container.querySelectorAll("article")].find(node => node.textContent?.includes("Sam task"))!;
    const allow = [...request.querySelectorAll("button")].find(node => node.textContent === t("trayPanel.allow"))!;
    await act(async () => allow.click());
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("second", "allow", undefined);
  });
});

// Notify me v2 item 6 (DESIGN "States: ... / problem /"): with nothing waiting, a bot's problem is the pill: the "!" glyph, the bot and
// its problem in the floats' words; previews off drops the name. Clicking it opens Murage with the app Open capability.
it("v2: the problem pill names the bot and its problem, and opens Murage", async () => {
  data = { ...data, items: [], pill: { state: "problem", count: 0, toggleToken: "toggle" }, trouble: { kind: "no-signal", name: "Bo" } };
  await mount();
  const line = container.querySelector<HTMLButtonElement>(".pill-problem")!;
  expect(line, "the problem state draws its own line").not.toBeNull();
  expect(line.querySelector(".pill-glyph")?.textContent).toBe("!");
  expect(line.textContent).toContain(`Bo: ${t("ux.l2a.today.bot.noSignal")}`);
  expect(container.querySelector(".pill-capsule")).toBeNull();
  await act(async () => { line.click(); });
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith("app");
  data = { ...data, trouble: { kind: "stopped", name: "" } }; await push();
  expect(container.querySelector(".pill-problem")!.textContent).toBe(`!${t("notificationSettings.attentionLabel")}`);
  expect(container.textContent).not.toContain("Bo");
});

it("pointer guard catches an immediate click on Allow in the expanded pill", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    await mount();
    await act(async () => { container.querySelector<HTMLButtonElement>(".pill-capsule")!.click(); });
    const allow = [...container.querySelectorAll("button")].find(node => node.textContent === t("trayPanel.allow"))!;
    await act(async () => { allow.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); });
    expect(bridge.act).not.toHaveBeenCalled();
    await click(t("trayPanel.allow"));
    expect(bridge.act).toHaveBeenCalledExactlyOnceWith("action", "allow", undefined);
  } finally { now.mockRestore(); }
});
