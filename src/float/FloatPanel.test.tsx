// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bubble } from "./Bubble";
import { Dock } from "./Dock";
import { MASCOT_BODIES } from "../../shared/mascot-bodies";
import { setLocale, t } from "@/lib/i18n";
import murageMark from "@/assets/brand/murage-mark.svg";
import type { AttentionItems, AttentionResult, AttentionWindowBridge } from "../attention-ui/bridge";

const DRAFT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
let root: Root, container: HTMLDivElement, bridge: AttentionWindowBridge, data: AttentionItems, change: () => void, rev = 0;
const button = (label: string) => [...container.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === label)!;
const click = async (label: string) => { await act(async () => button(label).click()); };
const choose = async (index = 0) => { await act(async () => (container.querySelectorAll(".float-bot")[index] as HTMLButtonElement).click()); };
const mount = async (kind: "bubble" | "dock" = "bubble") => { await act(async () => root.render(kind === "bubble" ? <Bubble /> : <Dock />)); };
const enterReply = async (value: string) => {
  await act(async () => {
    const input = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); await setLocale("en");
  const card = { cardId: "card", display: { botName: "Beta", title: "Read notes", willRun: "cat notes.txt\ncat more.txt" }, level: "", openToken: "card-open", actionToken: "card-action" };
  rev = 0;
  data = { ok: true, rev: 0, items: [card], openToken: "app", running: [], receipts: [], chief: null, bots: [
    { key: "a", name: "Alpha", state: "idle", openToken: "alpha-open", item: null },
    { key: "b", name: "Beta", state: "needs-you", openToken: "beta-open", item: card },
  ] };
  bridge = { items: vi.fn(async () => ({ ...data, rev: ++rev })), act: vi.fn(async () => ({ ok: true })), open: vi.fn(async () => ({ ok: true })),
    sendToChief: vi.fn(async () => ({ ok: true })), sendToPinned: vi.fn(async () => ({ ok: true })), pauseAutomations: vi.fn(async () => ({ ok: true })),
    hideForAnHour: vi.fn(async () => ({ ok: true })), setExpanded: vi.fn(async () => ({ ok: true })), onChange: vi.fn(cb => { change = cb; return vi.fn(); }) };
  window.attentionWindow = bridge; container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete window.attentionWindow; });

it("Bubble shows only the pinned avatar; quick chat sends cleaned words exactly once and no bot id", async () => {
  let finish!: (value: AttentionResult) => void;
  bridge.sendToPinned = vi.fn(() => new Promise<AttentionResult>(resolve => { finish = resolve; }));
  await mount(); expect(container.querySelectorAll(".float-bot")).toHaveLength(1); expect(container.querySelector(".float-chip")).toBeNull();
  await choose(); expect(bridge.setExpanded).toHaveBeenCalledWith(true); expect(bridge.items).toHaveBeenCalledTimes(2);
  expect(button(t("trayPanel.send")).disabled).toBe(true);
  const input = container.querySelector("input")!; expect(input.maxLength).toBe(4000);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  hello  ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { const send = button(t("trayPanel.send")); send.click(); send.click(); });
  expect(bridge.sendToPinned).toHaveBeenCalledExactlyOnceWith("hello", expect.stringMatching(DRAFT)); expect(bridge.sendToChief).not.toHaveBeenCalled();
  await act(async () => finish({ ok: true })); expect(container.textContent).toContain(t("float.sent"));
  expect(input.value).toBe("");
});
it("Bubble opens its pending card and dock clicks choose that bot's card with full detail and shared actions", async () => {
  data.bots = [data.bots![1]!]; await mount(); expect(container.querySelectorAll(".float-chip")).toHaveLength(1);
  await choose(); expect(container.querySelector("input")).toBeNull(); expect(container.querySelector("pre")!.textContent).toBe(data.items[0]!.display!.willRun);
  await click(t("trayPanel.deny")); expect(bridge.act).toHaveBeenCalledExactlyOnceWith("card-action", "deny", undefined);
  await act(async () => root.render(null));
  data.bots = [{ key: "a", name: "Alpha", state: "working", openToken: "alpha-open", item: null }, { key: "b", name: "Beta", state: "needs-you", openToken: "beta-open", item: data.items[0]! }];
  await mount("dock"); expect(container.querySelectorAll(".float-bot")).toHaveLength(2); expect(container.querySelectorAll(".float-chip")).toHaveLength(1);
  await choose(0); expect(container.querySelector("article")).toBeNull(); await click(t("projects.tabs.chat")); expect(bridge.open).toHaveBeenCalledWith("alpha-open");
  await choose(1); expect(container.querySelector("pre")!.textContent).toContain("cat more.txt");
  await click(t("trayPanel.allow")); expect(bridge.act).toHaveBeenLastCalledWith("card-action", "allow", undefined);
  expect(bridge.sendToPinned).not.toHaveBeenCalled();
});
it("an Open-only card has no answer buttons and never calls act", async () => {
  data.bots = [{ ...data.bots![1]!, item: { cardId: "private-card", display: null, level: "", openToken: "open-only" } }];
  await mount(); await choose(); expect(button(t("trayPanel.allow"))).toBeUndefined(); expect(button(t("trayPanel.reply"))).toBeUndefined();
  await click(t("trayPanel.open")); expect(bridge.open).toHaveBeenCalledExactlyOnceWith("open-only"); expect(bridge.act).not.toHaveBeenCalled();
});
it("the click boundary reads the current card even if the state did not change", async () => {
  data.bots = [data.bots![1]!]; await mount();
  data = { ...data, bots: [{ ...data.bots![0]!, item: { ...data.items[0]!, actionToken: "new-action", display: { botName: "Beta", title: "New request", willRun: "cat fresh.txt" } } }] };
  await choose(); expect(container.textContent).toContain("cat fresh.txt"); expect(container.textContent).not.toContain("cat more.txt");
  await click(t("trayPanel.allow")); expect(bridge.act).toHaveBeenCalledExactlyOnceWith("new-action", "allow", undefined);
});
it.each(["bubble", "dock"] as const)("%s retains the selected card and Reply through an unrelated bot transition", async kind => {
  // Put the pending bot first so the bubble also displays this card.
  data.bots = [data.bots![1]!, data.bots![0]!];
  await mount(kind); await choose(); await click(t("trayPanel.reply")); await enterReply("  Still writing  ");
  const input = container.querySelector("textarea")!;
  let finish!: (value: AttentionItems) => void;
  vi.mocked(bridge.items).mockImplementationOnce(() => new Promise<AttentionItems>(resolve => { finish = resolve; }));
  await act(async () => change());
  expect(container.querySelector("textarea")).toBe(input);
  expect(input.value).toBe("  Still writing  ");
  expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
  // Notify me v2 item 2: the reply row (field, Send, Cancel) replaces Allow/Deny/Reply/Open, so Cancel is the second control held here.
  expect(button(t("trayPanel.open"))).toBeUndefined(); expect(button(t("projects.common.cancel")).disabled).toBe(true);
  await click(t("trayPanel.sendReply")); await click(t("projects.common.cancel"));
  expect(container.querySelector("textarea")).toBe(input);
  expect(bridge.act).not.toHaveBeenCalled(); expect(bridge.open).not.toHaveBeenCalled();
  const renewed = { ...data.items[0]!, actionToken: "fresh-action", openToken: "fresh-open" };
  data = { ...data, items: [renewed], bots: [
    { ...data.bots![0]!, item: renewed, openToken: "fresh-bot-open" },
    { ...data.bots![1]!, state: "working" },
  ] };
  await act(async () => finish({ ...data, rev: ++rev }));
  expect(container.querySelector("textarea")).toBe(input);
  expect(bridge.setExpanded).toHaveBeenCalledExactlyOnceWith(true);
  expect(container.querySelector("main")!.classList.contains("float-expanded")).toBe(true);
  await click(t("trayPanel.sendReply"));
  expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-action", "reply", "Still writing");
});
it.each(["request", "previews"])("forgets the selected Reply on a %s identity change", async reason => {
  data.bots = [data.bots![1]!];
  await mount(); await choose(); await click(t("trayPanel.reply")); await enterReply("Private reply");
  const renewed = { ...data.items[0]!, actionToken: "renewed-action", openToken: "renewed-open" };
  data = { ...data, items: [renewed], bots: [{ ...data.bots![0]!, item: renewed }] };
  await act(async () => change()); expect(container.querySelector("textarea")!.value).toBe("Private reply");
  const original = data.items[0]!;
  const changed = { ...original, cardId: "changed", openToken: "changed-open",
    ...(reason === "previews" ? { display: null, actionToken: undefined } : {}) };
  data = { ...data, items: [changed], bots: [{ ...data.bots![0]!, item: changed }] };
  await act(async () => change());
  expect(container.querySelector("textarea")).toBeNull();
  const restored = { ...original, cardId: "restored", openToken: "restored-open" };
  data = { ...data, items: [restored], bots: [{ ...data.bots![0]!, item: restored }] };
  await act(async () => change()); await click(t("trayPanel.reply"));
  expect(container.querySelector("textarea")!.value).toBe("");
});
it.each(["reject", "refuse"])("a refresh %s removes private content, drafts and selection", async failure => {
  data.bots = [data.bots![1]!];
  await mount(); await choose(); await click(t("trayPanel.reply")); await enterReply("Private reply");
  const renewed = { ...data.items[0]!, actionToken: "renewed-action", openToken: "renewed-open" };
  data = { ...data, items: [renewed], bots: [{ ...data.bots![0]!, item: renewed }] };
  await act(async () => change()); expect(container.querySelector("textarea")!.value).toBe("Private reply");
  bridge.items = vi.fn(async () => { if (failure === "reject") throw new Error("read failed"); return { ok: false }; });
  await act(async () => change());
  expect(container.querySelector("article")).toBeNull(); expect(container.querySelector("textarea")).toBeNull();
  expect(container.textContent).not.toContain("cat notes.txt");
  expect(container.querySelector("main")!.classList.contains("float-expanded")).toBe(false);
  expect(container.querySelectorAll("button")).toHaveLength(0);
  expect(bridge.setExpanded).toHaveBeenLastCalledWith(false);
  expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("float.error"));
});
it("reads only on mount, clicks and pushes; removing the selected bot collapses and unsubscribe stops reads", async () => {
  const unsubscribe = vi.fn(); bridge.onChange = vi.fn(cb => { change = cb; return unsubscribe; });
  await mount("dock"); expect(bridge.items).toHaveBeenCalledTimes(1); await choose(1);
  data = { ...data, bots: [], items: [] }; await act(async () => change());
  expect(bridge.items).toHaveBeenCalledTimes(3); expect(container.querySelector("article")).toBeNull(); expect(bridge.setExpanded).toHaveBeenLastCalledWith(false);
  await act(async () => root.render(null)); expect(unsubscribe).toHaveBeenCalledOnce();
  await act(async () => change()); expect(bridge.items).toHaveBeenCalledTimes(3);
});
it.each(["bubble", "dock"] as const)("%s right click offers the gated hour hide; Escape collapses", async kind => {
  await mount(kind);
  await act(async () => container.querySelector("main")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  expect(container.querySelector('[role="menuitem"]')!.textContent).toBe(t("float.hideHour"));
  await click(t("float.hideHour")); expect(bridge.hideForAnHour).toHaveBeenCalledExactlyOnceWith();
  await act(async () => container.querySelector("main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(bridge.setExpanded).toHaveBeenLastCalledWith(false); expect(container.querySelector('[role="menu"]')).toBeNull();
});
it("a refused expansion leaves the card collapsed and shows a translated error", async () => {
  bridge.setExpanded = vi.fn(async () => ({ ok: false })); await mount(); await choose();
  expect(container.querySelector("form")).toBeNull(); expect(container.querySelector('[role="alert"]')!.textContent).toBe(t("float.error"));
});
it("F1d keeps a Reply on the selected bot card when a push overlaps a read that comes back superseded", async () => {
  data.bots = [data.bots![1]!]; await mount(); await choose(); await click(t("trayPanel.reply")); await enterReply("Float draft");
  const fresh = { ...data, items: [{ ...data.items[0]!, actionToken: "fresh-action", openToken: "fresh-open" }] } as AttentionItems;
  fresh.bots = [{ ...data.bots![0]!, item: fresh.items[0]! }];

  let finish1!: (value: AttentionResult | AttentionItems) => void, finish2!: (value: AttentionResult | AttentionItems) => void;
  const reads = vi.fn().mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish1 = resolve; }))
    .mockImplementationOnce(() => new Promise<AttentionResult | AttentionItems>(resolve => { finish2 = resolve; }))
    .mockImplementation(async () => ({ ...fresh, rev: ++rev }));
  bridge.items = reads as unknown as AttentionWindowBridge["items"];
  await act(async () => { change(); }); await act(async () => { change(); });
  await act(async () => { finish1({ ok: false, reason: "superseded" }); });
  expect(container.querySelector("textarea")?.value).toBe("Float draft");
  expect(container.querySelector("textarea")!.disabled).toBe(true); expect(button(t("trayPanel.sendReply")).disabled).toBe(true);
  await act(async () => { finish2({ ...fresh, rev: ++rev }); });
  expect(container.querySelector("textarea")!.disabled).toBe(false); expect(button(t("trayPanel.sendReply")).disabled).toBe(false);
  await click(t("trayPanel.sendReply"));
  expect(bridge.act).toHaveBeenCalledExactlyOnceWith("fresh-action", "reply", "Float draft");
});
it("F2 restores a Reply when the bot card is collapsed and chosen again with the same cardId", async () => {
  data.bots = [data.bots![1]!]; await mount(); await choose(); await click(t("trayPanel.reply")); await enterReply("Float draft");
  await click(t("float.collapse")); expect(container.querySelector("textarea")).toBeNull();
  await choose(); expect(container.querySelector("textarea")?.value).toBe("Float draft");
});

// N13 (ledger 1026; ASTRA e1f4090e80 High: no witness clicked the new buttons): every dock bot's card and the pinned bubble's card
// carry that bot's own Dictate and Call; a click opens that one-use capability and folds the card.
for (const kind of ["dock", "bubble"] as const) it(`N13: the ${kind}'s expanded card has Dictate and Call for its bot; each opens that bot's own capability`, async () => {
  data.bots = [{ key: "a", name: "Alpha", state: "idle", openToken: "alpha-open", item: null, dictateToken: "alpha-dictate", callToken: "alpha-call" },
    { key: "b", name: "Beta", state: "idle", openToken: "beta-open", item: null, dictateToken: "beta-dictate", callToken: "beta-call" }] as AttentionItems["bots"];
  await mount(kind); await choose(0);
  expect(button(t("float.dictate", { name: "Alpha" }))?.disabled).toBe(false);
  await click(t("float.dictate", { name: "Alpha" }));
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith("alpha-dictate");
  expect(bridge.setExpanded).toHaveBeenLastCalledWith(false);
  await choose(0);
  expect(button(t("calls.call", { name: "Alpha" }))?.disabled).toBe(false);
  await click(t("calls.call", { name: "Alpha" }));
  expect(vi.mocked(bridge.open).mock.calls.map(call => call[0])).toEqual(["alpha-dictate", "alpha-call"]);
});

it("the idle strip opens a one-line composer for the selected bot", async () => {
  await mount("dock"); await choose();
  expect(container.querySelector("input")).not.toBeNull();
});

it.each(["bubble", "dock"] as const)("%s shows identity and one row of three icon actions", async kind => {
  await mount(kind); await choose();
  const header = container.querySelector(".float-card-header")!;
  expect(header.querySelector(".float-avatar")).not.toBeNull();
  expect(header.querySelector("strong")?.textContent).toBe("Alpha");
  expect(header.querySelector(".float-card-identity span")?.textContent).toBe("Idle");
  for (const word of ["Hide for an hour", "Collapse"]) {
    expect(header.contains(button(word))).toBe(true);
    expect(button(word).title).toBe(word);
    expect(button(word).querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  }
  const send = container.querySelector('input + button[type="submit"]');
  expect(send).toBe(button("Send"));
  expect(send?.querySelector("svg")).not.toBeNull();
  const shortcuts = [...container.querySelectorAll(".float-voice button")];
  expect(shortcuts.map(node => node.textContent)).toEqual(["Dictate", "Call", "Chat"]);
  expect(shortcuts.every(node => node.querySelector('svg[aria-hidden="true"]'))).toBe(true);
});

it.each(["bubble", "dock"] as const)("%s keeps its exact draft after focusing a field and blurring for the mic handoff", async kind => {
  let panelState!: (open: boolean) => void, finish!: (value: AttentionResult) => void;
  bridge.onPanelState = cb => { panelState = cb; return () => {}; };
  bridge.open = vi.fn(() => new Promise<AttentionResult>(resolve => { finish = resolve; }));
  data.bots![0]!.dictateToken = "dictate";
  await mount(kind); await choose();
  const input = container.querySelector("input")!;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " Unsent draft ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    button("Collapse").focus();
    input.focus();
  });
  expect(input.value).toBe(" Unsent draft ");
  await click("Dictate to Alpha");
  await act(async () => panelState(false));
  expect(container.querySelector("input")).toBeNull();
  if (kind === "dock") { await choose(1); await act(async () => panelState(false)); }
  await choose();
  await act(async () => finish({ ok: true }));
  expect(container.querySelector("input")?.value).toBe(" Unsent draft ");
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith("dictate");
  expect(bridge.sendToPinned).not.toHaveBeenCalled();
});

const pointerAllow = async () => {
  await act(async () => { button(t("trayPanel.allow")).dispatchEvent(new MouseEvent("click", {
    bubbles: true, cancelable: true, detail: 1,
  })); });
};

it("pointer actions on the float are guarded for 400 milliseconds on open", async () => {
  let clock = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  try {
    await mount("dock"); await choose(1);
    await pointerAllow(); expect(bridge.act).not.toHaveBeenCalled();
    clock = 399;
    await pointerAllow(); expect(bridge.act).not.toHaveBeenCalled();
    clock = 400;
    await pointerAllow(); expect(bridge.act).toHaveBeenCalledTimes(1);
  } finally { now.mockRestore(); }
});

it("pointer actions are guarded again when the top request changes", async () => {
  let clock = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  try {
    await mount("dock"); await choose(1);
    clock = 1000;
    const next = { ...data.items[0]!, cardId: "next", actionToken: "next-action" };
    data = { ...data, items: [next], bots: [data.bots![0]!, { ...data.bots![1]!, item: next }] };
    await act(async () => change());
    await pointerAllow(); expect(bridge.act).not.toHaveBeenCalled();
    await click(t("trayPanel.allow")); expect(bridge.act).toHaveBeenLastCalledWith("next-action", "allow", undefined);
  } finally { now.mockRestore(); }
});

it("a native fold drops the selected card without dropping its Reply draft", async () => {
  let fold: (open: boolean) => void = () => {};
  bridge.onPanelState = cb => { fold = cb; return () => {}; };
  await mount("dock"); await choose(1); await click(t("trayPanel.reply")); await enterReply("Keep these words");
  await act(async () => fold(false));
  expect(container.querySelector("article")).toBeNull();
  expect(container.querySelector("textarea")).toBeNull();
  expect(bridge.setExpanded).toHaveBeenCalledExactlyOnceWith(true);
  await choose(1);
  expect(container.querySelector("textarea")?.value).toBe("Keep these words");
});

it("a successful bubble send clears its own composer even if Escape folded it while sending", async () => {
  let finish!: (value: AttentionResult) => void;
  bridge.sendToPinned = vi.fn(() => new Promise<AttentionResult>(resolve => { finish = resolve; }));
  await mount(); await choose();
  await act(async () => {
    const input = container.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "hello");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(t("trayPanel.send"));
  await act(async () => { container.querySelector("main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await act(async () => finish({ ok: true }));
  await choose();
  expect(container.querySelector("input")?.value).toBe("");
  expect(bridge.sendToPinned).toHaveBeenCalledExactlyOnceWith("hello", expect.stringMatching(DRAFT));
});

it.each(["bubble", "dock"] as const)("%s draws the chosen body and prop, and announces the bot and state", async kind => {
  Object.assign(data.bots![0]!, { state: "working", avatar: { color: "blue", mascotBody: "star", mascotProp: "glasses" } });
  await mount(kind);
  const face = container.querySelector(".float-bot")!;
  expect(face.querySelector("svg")?.innerHTML ?? "").toContain(MASCOT_BODIES.star.clip.match(/d="([^"]{40})/)![1]);
  expect(face.querySelector("[data-mascot-prop]")?.getAttribute("data-mascot-prop")).toBe("glasses");
  expect(face.getAttribute("aria-label")).toBe("Alpha: Working");
  expect(face.textContent).toBe("···");
});

it.each(["bubble", "dock"] as const)("%s shows 99+ and a glyph when a bot has both requests and a problem", async kind => {
  Object.assign(data.bots![0]!, { state: "problem", problem: "sign-in", needsYouCount: 105, avatar: { color: "blue" } });
  await mount(kind);
  const face = container.querySelector(".float-bot")!;
  expect([...face.querySelectorAll(".float-chip, .float-glyph")].map(node => node.textContent)).toEqual(["99+", "!"]);
  expect(face.getAttribute("aria-label")).toContain("Alpha: Sign in again");
  expect(face.getAttribute("aria-label")).toContain("99+");
});

it.each(["bubble", "dock"] as const)("%s shows the Murage mark and count when the bridge withholds previews", async kind => {
  Object.assign(data.bots![0]!, { name: "", state: "needs-you", needsYouCount: 3 });
  await mount(kind);
  const face = container.querySelector(".float-bot")!;
  expect(face.querySelector("img")?.getAttribute("src")).toBe(murageMark);
  expect(face.textContent).toBe("3");
  expect(face.getAttribute("aria-label")).toContain("Your bot: Needs you");
  expect(face.getAttribute("aria-label")).not.toContain("Alpha");
});

it.each(["bubble", "dock"] as const)("%s loads the portrait delivered by the gated bridge", async kind => {
  const photo = "data:image/png;base64,cGl4ZWxz";
  Object.assign(data.bots![0]!, { avatar: { color: "blue", mascotProp: "glasses", photo, avatarZoom: 1.5 } });
  await mount(kind);
  const image = container.querySelector<HTMLImageElement>(".float-bot img");
  expect(image?.getAttribute("src")).toBe(photo);
  await act(async () => image!.dispatchEvent(new Event("load")));
  expect(image!.style.display).toBe("");
  expect(image!.style.transform).toBe("scale(1.5)");
  expect(container.querySelector(".float-bot [data-mascot-prop]")).toBeNull();
});

it.each(["bubble", "dock"] as const)("%s: one draft keeps one send id until it is edited, cleared or sent", async kind => {
  Object.assign(data.bots![0]!, { messageToken: "alpha-message" });
  const answers: AttentionResult[] = [{ ok: false, reason: "delivery-unknown" }, { ok: false, reason: "arrived" }, { ok: false, reason: "arrived" }, { ok: true }, { ok: true }];
  const ids: string[] = [];
  bridge.sendToPinned = vi.fn(async (_text, id) => { ids.push(id); return answers[ids.length - 1]!; });
  bridge.sendToFloatBot = vi.fn(async (_token, _text, id) => { ids.push(id); return answers[ids.length - 1]!; });
  const type = async (value: string) => { await act(async () => {
    const input = container.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }); };
  const alert = () => container.querySelector(".float-card-content [role=alert]")?.textContent;
  await mount(kind); await choose(); await type("yes"); await click(t("trayPanel.send"));
  expect(alert()).toBe(t("send.checkFailed"));
  // folding the card away and coming back is still the same draft
  await click(t("float.collapse")); await choose(); await click(t("trayPanel.send"));
  expect(alert()).toBe(`${t("ux.l4b.submittedFailed")} ${t("ux.l4b.missing")}`);
  expect(container.querySelector("input")!.value).toBe("yes"); expect(container.textContent).not.toContain(t("float.sent"));
  await type(""); await type("yes"); await click(t("trayPanel.send"));
  await type("yes!"); await click(t("trayPanel.send"));
  expect(container.textContent).toContain(t("float.sent")); expect(container.querySelector("input")!.value).toBe("");
  await type("yes!"); await click(t("trayPanel.send"));
  expect(ids).toHaveLength(5); for (const id of ids) expect(id).toMatch(DRAFT);
  expect(ids[1]).toBe(ids[0]); expect(new Set(ids).size).toBe(4);
});
it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])("an Escape that drops a candidate keeps the quick chat open and its words (%j)", async signal => {
  await mount(); await choose();
  const input = () => container.querySelector("input");
  const escape = async (init: KeyboardEventInit) => { await act(async () => { input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init })); }); };
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "こん");
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await escape(signal);
  expect(input()?.value).toBe("こん"); expect(bridge.setExpanded).not.toHaveBeenCalledWith(false);
  await escape({});
  expect(input()).toBeNull(); expect(bridge.setExpanded).toHaveBeenLastCalledWith(false);
});

it.each(["bubble", "dock"] as const)("%s keyboard menu can collapse without hiding the window for an hour", async kind => {
  await mount(kind);
  await act(async () => container.querySelector("main")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true })));
  const action = button(t("float.collapse"));
  expect(action?.getAttribute("role")).toBe("menuitem");
  await act(async () => action.click());
  expect(bridge.setExpanded).toHaveBeenLastCalledWith(false);
  expect(bridge.hideForAnHour).not.toHaveBeenCalled();
});
