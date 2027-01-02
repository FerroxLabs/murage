// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Memory has its own panel and its own full page (design memory-files-2 section 10 and 3.7; pictures m-panel, m-page, m-720): one row at
// the top with one back arrow, no file tabs over it, and room for the chat beside it or under it.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, dispatched, host, key, open, owed, press, reset, row, rowIds, rows, search, sent, server, settled, status, surface, text, type, unmount, wait } from "./memory-panel/panel-fixture";

vi.mock("@/state/store", () => (globalThis as any).panelStore);

const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const area = (value: number) => Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => value });
const pane = () => host.querySelector<HTMLElement>('[data-testid="memory-pane"]');
const place = () => pane()?.dataset.place;
const last = (type: string) => dispatched.filter(item => item.type === "workspacePane" && item.action.type === type).at(-1)?.action;
const inspect = () => { server.on.inspect = body => ({ record: { ...row(body.id), text: `${body.id} text` }, evidence: [], lineage: [] }); };
beforeEach(() => { vi.resetModules(); reset(); server.on.list = () => ({ records: [row("tea"), row("dates")], scopeIds: ["scope-sable"] }); inspect(); });
afterEach(async () => { await unmount(); if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width); else delete (HTMLElement.prototype as any).clientWidth; });

describe("its own panel", () => {
  it("has one row at the top: back, the title, full page, More and Close, and no file tabs", async () => {
    await open();
    expect(host.querySelectorAll('[role="tablist"]')).toHaveLength(0);
    expect(host.querySelector('[data-testid="workspace-pane"]')).toBeNull();
    const head = pane()!.querySelector("header")!;
    expect([...head.querySelectorAll("button")].map(item => item.getAttribute("aria-label"))).toEqual(["Back to Sable's settings", "Open as a full page", "Reload and help", "Close"]);
    expect(head.textContent).toBe("Sable's memory");
  });
  it("the one arrow goes a level up each time: from an opened memory to the list, from the list to the bot's settings", async () => {
    await open(); await act(async () => rows()[1].click()); await settled();
    expect(button("Back to Sable's settings")).toBeUndefined();
    await press("Back to everything Sable knows"); await wait(40);
    expect(document.activeElement).toBe(rows()[1]);
    await press("Back to Sable's settings");
    expect(dispatched.at(-1)).toEqual({ type: "toggleSettings", open: true, botId: "sable", intent: { section: "memory" } });
  });
  it("More has Reload, which asks the server again, and Help", async () => {
    await open(); const before = sent("list").length;
    await press("Reload and help"); expect(button("Help")).toBeDefined(); await press("Reload"); await settled();
    expect(sent("list").length).toBeGreaterThan(before);
  });
  it("Escape closes what is open first, then the panel, and gives the keyboard back to where it came from", async () => {
    const from = document.createElement("button"); document.body.append(from); from.focus();
    await open(); expect(pane()!.contains(document.activeElement)).toBe(true);
    await act(async () => rows()[0].click()); await settled();
    await key(host.querySelector('[data-testid="memory-panel"] header button')!, "Escape"); await wait(40);
    expect(pane()).not.toBeNull(); expect(rowIds()).toEqual(["tea", "dates"]);
    await key(rows()[0], "Escape"); await wait(40);
    expect(last("setOpen")).toEqual({ type: "setOpen", open: false });
    expect(document.activeElement).toBe(from); from.remove();
  });
});

describe("where it stands", () => {
  it.each([[1440, "beside"], [1080, "beside"], [1079, "over"], [720, "over"], [560, "over"], [559, "phone"], [390, "phone"]])("%i px wide: %s", async (value, expected) => {
    area(value); await open();
    expect(place()).toBe(expected);
    // only on a phone is the chat out of reach
    expect(last("setCompact")).toEqual({ type: "setCompact", compact: expected === "phone", covers: expected === "phone" });
  });
  it("is 400 wide, is made wider and narrower with the keyboard, and never takes the chat's 720", async () => {
    area(1200); await open();
    const edge = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Panel width"]')!;
    expect(pane()!.style.width).toBe("400px");
    await key(edge(), "ArrowRight"); expect(pane()!.style.width).toBe("384px");
    await key(edge(), "ArrowLeft", { shiftKey: true }); expect(pane()!.style.width).toBe("448px");
    await key(edge(), "ArrowLeft", { shiftKey: true }); expect(pane()!.style.width).toBe("480px");
    for (let turn = 0; turn < 3; turn++) await key(edge(), "ArrowRight", { shiftKey: true });
    expect(pane()!.style.width).toBe("360px");
    await unmount(); await open(); expect(pane()!.style.width).toBe("360px");
  });
  it("a phone has no full page to open and no edge to drag", async () => {
    area(390); await open();
    expect(button("Open as a full page")).toBeUndefined(); expect(host.querySelector('[role="separator"][aria-label="Panel width"]')).toBeNull();
    expect(button("Close")).toBeDefined();
  });
});

describe("the full page", () => {
  const page = async () => { area(1400); await open(); await press("Open as a full page"); await settled(); };
  it("keeps the words in the search and shows the list and the opened memory side by side", async () => {
    area(1400); await open(); await type(search(), "te"); await wait(250);
    await press("Open as a full page"); expect(place()).toBe("page"); expect(search().value).toBe("te");
    expect(text()).toContain("Open a memory from the list to read it here.");
    await act(async () => rows()[1].click()); await settled();
    expect(rowIds()).toEqual(["tea", "dates"]); expect(rows()[1].getAttribute("aria-current")).toBe("true");
    expect(host.querySelector('[data-testid="memory-record-text"]')?.textContent).toContain("dates text");
    await press("Show beside the chat"); expect(place()).toBe("beside"); expect(rowIds()).toEqual([]); expect(text()).toContain("dates text");
  });
  it("with less than 840 the opened memory takes the place of the list", async () => {
    area(800); await open(); await press("Open as a full page");
    await act(async () => rows()[0].click()); await settled();
    expect(rowIds()).toEqual([]); expect(button("Back to everything Sable knows")).toBeDefined();
  });
  it.each([["People", "memory-people-heading"], ["Bring in notes", "memory-import-heading"]])("%s opens that part of the memory settings", async (label, anchor) => {
    await page(); await press(label);
    expect(dispatched).toContainEqual({ type: "toggleAppSettings", open: true, section: "memory", anchor });
  });
  it("shows another bot's memories from the bot's name", async () => {
    await page(); await press("Whose memory: Sable. Change"); await press("Moss"); await settled();
    expect(dispatched).toContainEqual({ type: "select", id: "moss" }); expect(sent("list").at(-1)).toMatchObject({ botId: "moss" });
    expect(text()).toContain("Moss's memory");
  });
  it("offers all bots only with All details on, and leaves out what belongs to one bot", async () => {
    await page(); await press("Whose memory: Sable. Change"); expect(button("All bots")).toBeUndefined();
    await press("Sable");
    await press("Show: Current. Change"); await press([...host.querySelectorAll('[role="menuitemcheckbox"]')][0]!.textContent!); await settled();
    await press("Whose memory: Sable. Change"); await press("All bots"); await settled();
    const asked = sent("list").at(-1)!; expect(asked.botId).toBeUndefined(); expect(asked.threadId).toBeUndefined();
    expect(text()).toContain("Memory of all bots"); expect(button("Whose memory: All bots. Change")).toBeDefined();
  });
});

describe("who sees it", () => {
  it("a screen that is not the owner's computer gets the one sentence, a way to close, and no rows", async () => {
    surface({ surface: "remote" }); await open(); await settled();
    expect(sent("list")).toHaveLength(0); expect(rowIds()).toEqual([]); expect(button("Close")).toBeDefined(); expect(button("Open as a full page")).toBeUndefined();
  });
  it("a caller the server refuses gets the same", async () => {
    server.status = Object.assign(new Error("no"), { status: 403, body: { error: "no" } }); await open(); await settled();
    expect(rowIds()).toEqual([]); expect(button("Close")).toBeDefined(); server.status = status();
  });
});

it("a refused panel exposes no bot name, including its complementary landmark", async () => {
  server.status = Object.assign(new Error("no"), { status: 403 }); await open(); await settled();
  expect(pane()!.outerHTML).not.toContain("Sable");
});

it("leaving All bots for Current restores just this bot with All details off", async () => {
  window.sessionStorage.setItem("murage-memory-all-details", "1");
  area(1400); await open(); await press("Open as a full page"); await settled();
  await press("Whose memory: Sable. Change"); await press("All bots"); await settled();
  await press("Show: All details. Change"); await press(document.querySelector('[role="menuitemcheckbox"]')!.textContent!); await settled();
  expect(sent("list").filter(body => !body.kinds).at(-1)).toEqual({ action: "list", botId: "sable", pinnedFirst: true });
});

it("A3 a late All bots Check again refreshes only the current bot", async () => {
  area(1400); sessionStorage.setItem("murage-memory-all-details", "1");
  localStorage.setItem("murage.memory.check.sable", JSON.stringify([{ id: "tea", version: 1 }]));
  server.on.list = body => ({ records: [row(body.botId ?? "unrestricted")] });
  let finish!: () => void;
  server.on.inspect = () => new Promise(resolve => { finish = () => resolve({ record: row("tea"), evidence: [] }); });
  await open(); await press("Open as a full page"); await press("Whose memory: Sable. Change"); await press("All bots");
  await press("Check again"); await press("Whose memory: All bots. Change"); await press("Sable");
  expect(rowIds()).toEqual(["sable"]);
  await act(async () => finish()); await settled();
  expect(rowIds()).toEqual(["sable"]);
});

it("A7 Forget invalidates the list even after another detail opens", async () => {
  area(1400); let finish!: () => void;
  server.on.forget = () => new Promise(resolve => { finish = () => { server.on.list = () => ({ records: [row("dates")] }); resolve({ status: "excluded" }); }; });
  await open(); await press("Open as a full page"); await act(async () => rows()[0].click());
  await press("Forget"); await press("Forget it"); await act(async () => rows()[1].click());
  await act(async () => finish()); await settled();
  expect([rowIds(), host.querySelector("[data-memory-detail-id]")?.getAttribute("data-memory-detail-id")]).toEqual([["dates"], "dates"]);
});

it("A5 Forget clears the hidden waiting editor even while its refresh stalls", async () => {
  area(1400);
  const candidate = row("tea", { state: "candidate" });
  server.on["waiting-list"] = () => ({ items: [{ ...candidate, reasons: [], later: false }], summary: { subjects: [{ kind: "bot", id: "sable", waiting: 1, everyday: 1, later: 0 }], total: 1, later: 0 } });
  server.on.inspect = () => ({ record: candidate, evidence: [] });
  server.on.forget = () => { server.on.list = () => ({ records: [] }); server.on["waiting-list"] = () => new Promise(() => {}); return { status: "excluded" }; };
  await open(); await press("Open as a full page"); await press("Change: tea text");
  await press("Show: Current. Change"); await press(host.querySelector('[role="menuitemcheckbox"]')!.textContent!);
  await act(async () => rows()[0].click()); await press("Forget"); await press("Forget it"); await settled();
  expect(host.querySelector("textarea")).toBeNull();
  await press("Back to plain memories"); await settled();
  expect(text()).not.toContain("tea text");
});

it("a late Forget removes the same item from a newly mounted view", async () => {
  area(1400); sessionStorage.setItem("murage-memory-all-details", "1");
  let finish!: () => void;
  server.on.forget = () => new Promise(resolve => { finish = () => { server.on.list = () => ({ records: [] }); resolve({ status: "excluded" }); }; });
  await open(); await press("Open as a full page"); await act(async () => rows()[0].click());
  await press("Forget"); await press("Forget it");
  await press("Whose memory: Sable. Change"); await press("All bots"); await act(async () => rows()[0].click());
  await press("Change"); expect(host.querySelector("textarea")?.value).toBe("tea text");
  await act(async () => finish()); await settled();
  expect([rowIds(), !!host.querySelector("textarea"), text().includes("tea text")]).toEqual([[], false, false]);
});

it("R3 promoted detail disappears when its source is forgotten", async () => {
  area(1400);
  let finish!: () => void;
  server.on.forget = () => new Promise(resolve => { finish = () => {
    server.on.list = () => ({ records: [] });
    server.on.inspect = body => ({ record: row(body.id, { state: "deleted", text: "" }), evidence: [] });
    resolve({ status: "excluded" });
  }; });
  await open(); await press("Open as a full page"); await act(async () => rows()[0].click());
  await press("Forget"); await press("Forget it"); await act(async () => rows()[1].click());
  expect(host.querySelector("[data-memory-record], [data-testid=memory-record-text]")?.textContent).toContain("dates text");
  await act(async () => finish()); await settled();
  expect([rowIds(), text().includes("dates text"), !!button("Change")]).toEqual([[], false, false]);
});

it("lets the owner finish engine cleanup from the bot's Memory panel and keeps the answer", async () => {
  await owed([{ id: "owed:codex", text: "Codex is still open.", label: "Codex", code: "engine-open", tryAgain: true }]);
  const kept = "Codex's private copy of this conversation";
  server.on["deletions-retry"] = () => ({ notices: [], rev: 2, result: { leftovers: [{ what: kept, where: "Codex's history on this computer" }] } });
  await open();
  expect(button("Finish now")).toBeDefined();
  await press("Finish now");
  expect(sent("deletions-retry")).toHaveLength(1);
  expect(button("Finish now")).toBeUndefined();
  expect(text()).toContain(kept);
});
