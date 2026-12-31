// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Memory panel M8 (design memory-files-2, 2.10; picture m-stores): both memory stores. With the new one on, what cannot work says so before
// it is pressed; answers follow server/memcore/door.ts and the refusal of server/memory/settings.ts.
import { installDOMHarness } from "@/testing/dom-harness";
import { act } from "react";
import { onTestFinished, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { button, dispatched, host, open, press, refusal, reset, row, rowIds, rows, search, sent, server, settled, status, text, type, unmount, wait } from "./memory-panel/panel-fixture";

beforeAll(() => installDOMHarness());
vi.mock("@/state/store", () => (globalThis as any).panelStore);

const saved = (noteId: string, over: Record<string, unknown> = {}) => ({ noteId, botId: "sable", place: "direct", text: `${noteId} words`, at: Date.now() - 120_000, state: "active", pinned: false, ...over });
const held = (heldId: string) => ({ heldId, botId: "sable", place: "direct", text: `${heldId} words`, at: Date.now() });
let notes: any[] = [], waiting: any[] = [], items: any[] = [];
const summary = () => ({ subjects: items.length ? [{ kind: "bot", id: "sable", name: "Sable", waiting: items.length, later: 0, everyday: items.length }] : [], total: items.length, later: 0 });
const moved = () => { throw refusal(409, "MEMORY_MOVED_TO_CORE: saves are kept in the new memory now; this old item cannot be kept or changed"); };
const newStore = () => { server.on["notes-list"] = () => ({ notes, waiting }); };
let record: Record<string, unknown> = {};
beforeEach(() => {
  vi.resetModules(); reset(); notes = []; waiting = []; items = []; record = {};
  server.on.list = () => ({ records: [row("tea", record)], scopeIds: ["scope-sable"] });
  server.on.inspect = body => ({ record: { ...row(body.id, record), version: body.version }, evidence: [], lineage: [] });
  server.on["waiting-list"] = () => ({ items, summary: summary() }); server.on["waiting-summary"] = summary;
});
afterEach(unmount);
const openTea = async () => { await open(); await act(async () => rows()[0].click()); await settled(); };
const off = (label: string) => (button(label) as HTMLButtonElement | undefined)?.disabled;

describe("today's store", () => {
  it("is asked once per open and shows nothing of the new one", async () => {
    await open(); await press("Reload and help"); await press("Reload"); await settled();
    expect(sent("notes-list")).toHaveLength(1); expect(text()).not.toContain("Saved notes");
    await act(async () => rows()[0].click()); await settled(); expect(off("Change")).toBe(false); expect(off("Pin")).toBe(false);
  });
  it("Memory is off: says that turning it on brings in notebooks, and offers it without", async () => {
    server.status = status({ mode: "off", storedMode: "off", capture: "off", recall: "off" }); await open();
    expect(text()).toContain("Turning it on also brings in the notebooks Murage finds for your bots. The originals stay where they are.");
    server.on.configure = () => { server.status = status(); return server.status; };
    await press("Turn on only"); await settled();
    expect(sent("configure")).toEqual([{ action: "configure", mode: "active" }]); expect(sent("enable-and-import")).toEqual([]);
    expect(text()).toContain("Memory is on."); expect(button("Turn on only")).toBeUndefined();
  });
  it("Turn on and bring in notebooks sends today's request; a refusal is said and the card stays", async () => {
    server.status = status({ mode: "off", storedMode: "off" }); server.on["enable-and-import"] = () => { throw refusal(400, "no"); };
    await open(); await press("Turn on and bring in notebooks"); await settled();
    expect(sent("enable-and-import")).toEqual([{ action: "enable-and-import" }]); expect(host.querySelector('[role="alert"]')).not.toBeNull(); expect(text()).not.toContain("Memory is on."); expect(button("Turn on only")).toBeDefined();
  });
  it("memory held off by a safety stop offers no switch that would not work", async () => {
    server.status = status({ mode: "off", storedMode: "active", held: true }); await open(); expect(text()).toContain("Memory is off"); expect(button("Turn on only")).toBeUndefined();
  });
});

describe("the new store", () => {
  beforeEach(newStore);
  it("Memory is off: nothing is brought in, one button", async () => {
    server.status = status({ mode: "off", storedMode: "off" }); await open();
    expect(text()).toContain("Turning it on starts learning and recall. Nothing is brought in."); expect(button("Turn on and bring in notebooks")).toBeUndefined();
    server.on.configure = () => { server.status = status(); return server.status; }; await press("Turn memory on"); await settled(); expect(sent("configure")).toEqual([{ action: "configure", mode: "active" }]);
  });
  it("saved notes are rows of their own, page on their own, and are said to be left out of a search", async () => {
    notes = [saved("pay", { pinned: true }), saved("old", { state: "replaced" })];
    server.on["notes-list"] = body => body.before ? { notes: [saved("far")], waiting: [] } : { notes, waiting, before: 7 };
    await open(); expect(rowIds()).toEqual(["tea", "pay"]); expect(rows()[1].textContent).toContain("Saved note · 2 min ago"); expect(rows()[1].getAttribute("aria-label")).toContain("Pinned.");
    await press("Show older notes"); await settled(); expect(sent("notes-list").at(-1)).toEqual({ action: "notes-list", botId: "sable", before: 7, limit: 50 }); expect(rowIds()).toEqual(["tea", "pay", "far"]);
    await type(search(), "pay"); await wait(260); await settled(); expect(rowIds()).toEqual(["tea"]); expect(text()).toContain("Saved notes are not part of this search or filter.");
  });
  it("only saved notes: the bot is not called empty", async () => {
    server.on.list = () => ({ records: [], scopeIds: [] }); notes = [saved("pay")]; await open(); await settled();
    expect(rowIds()).toEqual(["pay"]); expect(text()).not.toContain("Bring in notes");
  });
  it("a saved note can be forgotten and nothing else, and other lines with its words are asked about", async () => {
    notes = [saved("pay")]; server.on["notes-forget"] = () => { notes = []; return { notes: 1, entries: 1, stored: true, done: false, pending: ["engine-sessions"], also: [{ id: "l1", threadId: "task", text: "pay on time" }] }; };
    server.on["lines-forget"] = () => ({ lines: 1, stored: true, done: false });
    await open(); await act(async () => rows()[1].click()); await settled();
    expect(text()).toContain("To change it, tell Sable the new words in the chat."); for (const label of ["Change", "Pin", "More"]) expect(button(label)).toBeUndefined();
    await press("Forget"); expect(sent("notes-forget")).toEqual([]); await press("Forget it"); await settled();
    expect(sent("notes-forget")).toEqual([{ action: "notes-forget", noteIds: ["pay"] }]); expect(text()).toContain("Also remembered: pay on time");
    await act(async () => host.querySelector<HTMLInputElement>('article input[type=checkbox]')!.click());
    await press("Forget these too"); await settled(); expect(sent("lines-forget")).toEqual([{ action: "lines-forget", lines: [{ id: "l1", threadId: "task" }] }]);
    expect(rowIds()).toEqual(["tea"]); expect(text()).toContain("A forget isn't finished"); expect(text()).not.toContain("Forgotten.");
  });
  it("a note whose copies are still being wiped is not called forgotten; no answer is not called unchanged", async () => {
    notes = [saved("pay")]; server.on["notes-forget"] = () => ({ notes: 1, entries: 1, stored: true, done: false, pending: ["legacy-copy"] });
    await open(); await act(async () => rows()[1].click()); await press("Forget"); await press("Forget it"); await settled(); expect(text()).toContain("Not fully forgotten yet: a copy from before this update still holds it.");
    server.on["notes-forget"] = () => { throw new TypeError("Failed to fetch"); };
    await act(async () => rows()[1].click()); await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("Murage didn't hear back."); expect(text()).not.toContain("Nothing was changed");
  });
  it("an older memory: Forget and Put away work, Change, Pin, sharing and skills do not, and it says why", async () => {
    await openTea(); expect(off("Change")).toBe(true); expect(off("Pin")).toBe(true); expect(off("Forget")).toBe(false);
    expect(text()).toContain("This is an older memory. It can be forgotten or put away, not changed, pinned or shared. To change it, tell Sable the new words in the chat.");
    await press("More"); expect([...host.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toHaveLength(1); expect(host.querySelector('[role="menuitem"]')!.textContent).toContain("Put away");
  });
  it("an older pinned memory can be unpinned; one put away cannot be used again from here", async () => {
    record = { ownerPinned: true }; await openTea(); expect(off("Unpin")).toBe(false); server.on.pin = () => ({}); await press("Unpin"); expect(sent("pin")).toEqual([{ action: "pin", id: "tea", version: 1, pinned: false }]);
    await unmount(); record = { state: "archived" }; await openTea(); await press("More");
    const again = host.querySelector<HTMLButtonElement>('[role="menuitem"]')!; expect(again.disabled).toBe(true); expect(again.textContent).toContain("Can't be used again from here. Tell Sable in the chat.");
  });
  it("a held save is kept or not; an older waiting item can only go or wait", async () => {
    waiting = [held("jamie")]; items = [{ id: "news", version: 1, text: "news words", group: "everyday", rank: 1, reasons: [], origin: "bot-worked-out", at: Date.now(), later: false, scopeLabel: "Sable" }];
    server.on["held-approve"] = body => { waiting = []; notes = [saved("jamie")]; return { results: [{ heldId: body.heldIds[0], noteId: "jamie" }] }; };
    await open(); expect(text()).toContain("2 waiting for your OK"); expect(text()).toContain("Sable wants to save this note."); await press("See all 2");
    expect(button("Keep: news words")).toBeUndefined(); expect(button("Change: news words")).toBeUndefined(); expect(button("Keep the 1 everyday one")).toBeUndefined();
    expect(button("Don't keep: news words")).toBeDefined(); expect(button("Later: news words")).toBeDefined(); expect(text()).toContain("An older item. It can't be kept from here. If it is right, tell Sable in the chat.");
    await press("Keep: jamie words"); await settled(); expect(sent("held-approve")).toEqual([{ action: "held-approve", heldIds: ["jamie"] }]); expect(text()).toContain("Kept."); await press("Show less"); expect(rowIds()).toContain("jamie");
  });
  it("a changed notebook can only stop being tracked: bringing in is refused with this store", async () => {
    server.on["import-review-list"] = () => ({ links: [{ id: "link", selection: { kind: "bot", botId: "sable" }, error: "MEMORY_IMPORT_REVIEW_CONFLICT" }] });
    await open(); await settled(); expect(button("Stop tracking")).toBeDefined(); expect(button("Review the change")).toBeUndefined();
    await unmount(); delete server.on["notes-list"]; await open(); await settled(); expect(button("Stop tracking")).toBeDefined(); expect(button("Review the change")).toBeDefined();
  });
  it("a save the server could not decide is not called kept", async () => {
    waiting = [held("jamie")]; server.on["held-approve"] = () => ({ results: [{ heldId: "jamie", error: "MEMORY_HELD_UNKNOWN" }] });
    await open(); await press("Keep: jamie words"); await settled(); expect(text()).toContain("That did not work. Nothing was changed."); expect(text()).not.toContain("Kept.");
  });
});

it("the store changed while the panel was open: the typed words stay, the reason is said, and they can be copied", async () => {
  const copied: string[] = []; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (words: string) => { copied.push(words); } } });
  server.on.correct = moved; await openTea(); await press("Change"); await type(host.querySelector("textarea")!, "tea at four"); newStore(); await press("Save"); await settled();
  expect(host.querySelector("textarea")!.value).toBe("tea at four"); expect(text()).toContain("This older memory can't be changed here any more. Tell Sable the new words in the chat and it saves them as a note. Your words are still in the box.");
  expect(button("Save")).toBeUndefined(); expect(button("Try again")).toBeUndefined(); await press("Copy my words"); expect(copied).toEqual(["tea at four"]); expect(button("Copied")).toBeDefined();
  await press("Cancel"); expect(off("Change")).toBe(true);
});
it("saved notes that cannot be read are said, not left out silently", async () => {
  server.on["notes-list"] = () => { throw refusal(503, "x"); }; await open(); expect(text()).toContain("Saved notes did not load."); expect(rowIds()).toEqual(["tea"]);
  notes = [saved("pay")]; newStore(); await press("Try again"); await settled(); expect(rowIds()).toEqual(["tea", "pay"]);
});

it("A4 saved and waiting notes name their exact place and Keep confirms it", async () => {
  notes = [saved("map", { place: "room:garden" })]; waiting = [{ ...held("report"), place: "guest:sable:fern" }]; newStore();
  server.on["held-approve"] = () => { waiting = []; return { results: [{ heldId: "report", noteId: "new" }] }; };
  await open();
  expect([rows()[1].textContent!.includes("garden"), host.querySelector("[data-memory-item]")!.textContent!.includes("fern")]).toEqual([true, true]);
  await press("Keep: report words"); await settled();
  expect(text()).toContain("Kept. Sable · a guest chat · fern");
  await act(async () => rows()[1].click()); expect(host.querySelector("article")?.textContent).toContain("garden");
});
it("A6 a forgotten saved note disappears before notes-list replies", async () => {
  notes = [saved("map")]; newStore();
  server.on["notes-forget"] = () => { server.on["notes-list"] = () => new Promise(() => {}); return { stored: true, pending: [] }; };
  await open(); await act(async () => rows()[1].click()); await press("Forget"); await press("Forget it");
  expect([rowIds(), text().includes("map words"), text().includes("Loading saved notes")]).toEqual([["tea"], false, true]);
});
it("a pending notes list cannot call the bot empty", async () => {
  server.on.list = () => ({ records: [] }); server.on["notes-list"] = () => new Promise(() => {});
  await open(); await settled(); expect(text()).not.toContain("hasn't kept anything yet");
});

it("lost held approval with no readable answer cannot promise nothing changed", async () => {
  waiting = [held("report")]; newStore();
  server.on["held-approve"] = () => {
    server.on["notes-list"] = () => { throw new TypeError("Failed to fetch"); };
    throw new TypeError("Failed to fetch");
  };
  await open(); await press("Keep: report words");
  expect(text()).toContain("Murage didn't hear back.");
  expect(text()).not.toContain("Nothing was changed");
  expect(text()).not.toContain("report words");
});

it("R3 lost lines reply clears the offered words", async () => {
  notes = [saved("pay")]; newStore();
  server.on["notes-forget"] = () => { notes = []; return { notes: 1, stored: true, pending: [], also: [{ id: "line", threadId: "task", text: "pay on time" }] }; };
  server.on["lines-forget"] = () => { throw new TypeError("offline"); };
  await open(); await act(async () => rows()[1].click());
  await press("Forget"); await press("Forget it"); expect(text()).toContain("pay on time");
  await act(async () => host.querySelector<HTMLInputElement>('article input[type=checkbox]')!.click());
  await press("Forget these too"); await settled();
  expect([sent("lines-forget").length, text().includes("pay on time"), !!button("Forget these too"), text().includes("didn't hear back")]).toEqual([1, false, false, true]);
});

it("R4 old store controls after Forget", async () => {
  server.status = status({ mode: "off", storedMode: "off", capture: "off", recall: "off" });
  server.on.forget = () => { server.on.list = () => ({ records: [] }); return {}; };
  await openTea(); await press("Forget"); await press("Forget it"); await settled();
  expect([sent("forget").length, !!button("Turn on only"), !!button("Turn on and bring in notebooks")]).toEqual([1, true, true]);
});

it("3A12 panel keeps unticked matches and reports unfinished chat cleanup", async () => {
  notes = [saved("pay")]; newStore();
  const match = { id: "second", threadId: "another" };
  server.on["notes-forget"] = () => { notes = []; return { stored: true, done: true, pending: [], also: [
    { id: "first", threadId: "one", text: "Keep this." }, { ...match, text: "Remove this." },
  ] }; };
  server.on["lines-forget"] = () => ({ lines: 1, stored: true, done: false });
  await open(); await act(async () => rows()[1].click()); await settled();
  await press("Forget"); await press("Forget it"); await settled();
  const boxes = [...host.querySelectorAll<HTMLInputElement>('article input[type=checkbox]')];
  expect([boxes.map(box => box.checked), button("Forget these too")?.hasAttribute("disabled")]).toEqual([[false, false], true]);
  await act(async () => boxes[1]!.click());
  await press("Forget these too"); await settled();
  expect(sent("lines-forget")).toEqual([{ action: "lines-forget", lines: [match] }]);
  expect(text()).toContain("A forget isn't finished");
  expect(text()).not.toContain("Forgotten.");
});

it("2C3 remembered reply opens its precise record and version outside the visible list", async () => {
  const { createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { LearnedChip } = await import("./LearnedChip");
  const { rememberedItemFromFrame, chipHandlers } = await import("@/lib/learned-chips");
  const parsed = rememberedItemFromFrame({ botId: "sable", threadId: "task", eventId: "event", replyMessageId: "reply", text: "tea text", template: 1, recordId: "other", recordVersion: 3 })!;
  await open(); await settled();
  const element = document.createElement("div"); document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(LearnedChip, { botName: "Sable", defaultOpen: true, items: [parsed.item], handlers: chipHandlers(vi.fn(), "sable") })));
    await settled();
    const link = button("Inspect memory", element);
    expect(link).toBeDefined();
    await act(async () => link!.click()); await settled();
    expect(sent("inspect").at(-1)).toMatchObject({ id: "other", version: 3 });
    expect(host.querySelector('[data-testid="memory-record-text"]')?.textContent).toBe("other text");
  } finally { await act(async () => root.unmount()); element.remove(); }
});


it("3A13 a bot note opens its listed bot while its scope label is unavailable", async () => {
  server.status = status({ scopes: [] });
  record = { kind: "commitment", scopeId: "scope-moss", chat: null };
  server.on.list = () => ({ records: [row("tea", { ...record, bot: { id: "moss", name: "Moss" } })], scopeIds: ["scope-moss"] });
  await openTea();
  const link = button("Memory settings", host.querySelector("article")!);
  expect(link).toBeDefined();
  await act(async () => link!.click());
  expect(dispatched).toContainEqual({ type: "toggleSettings", open: true, botId: "moss", intent: { section: "memory" } });
});

it.each(["team", "room", "project"])("3A13 a %s note without a bot never links to the current bot's editor", async scopeKind => {
  record = { kind: "commitment", scopeId: "shared", scopeKind, bot: null, chat: null };
  server.status = status({ scopes: [{ id: "shared", kind: scopeKind, ownerKey: "group", label: "Group" }] });
  server.on.list = () => ({ records: [row("tea", record)], scopeIds: ["shared"] });
  await openTea();
  const detail = host.querySelector("article")!;
  expect(detail.textContent).toContain("tea text");
  expect(button("Memory settings", detail)).toBeUndefined();
});

it("FS8 saved note Forget on the memory page offers the unticked notebook", async () => {
  const restore = installDOMHarness(); onTestFinished(restore);
  newStore(); notes = [saved("note")];
  server.on["notes-forget"] = () => ({ notes: 1, stored: true, pending: [], similar: [{ id: "one", text: "A second note.", kind: "notebook", place: "Sable's notebook" }] });
  await open(); await act(async () => rows()[1].click()); await settled();
  await press("Forget"); await press("Forget it"); await settled();
  expect(button("Forget these 0 too")?.hasAttribute("disabled")).toBe(true);
  await press("Keep them");
  expect(text()).not.toContain("A second note.");
});

it("Memory keeps the matching chat optional after a notebook confirmation", async () => {
  const restore = installDOMHarness(); onTestFinished(restore);
  newStore(); notes = [saved("note")];
  server.on["notes-forget"] = () => ({ notes: 1, stored: true, pending: [], also: [{ id: "chat", threadId: "task", text: "The gate is blue." }],
    similar: [{ id: "one", text: "A second note.", kind: "notebook", place: "Sable's notebook" }] });
  server.on["forget-similar"] = body => ({ removed: body.ids });
  await open(); await act(async () => rows()[1].click()); await settled();
  await press("Forget"); await press("Forget it"); await settled();
  await act(async () => host.querySelector<HTMLInputElement>(".forget-similar input")!.click());
  await press("Forget this 1 too"); await settled();
  expect(sent("forget-similar")).toEqual([{ action: "forget-similar", ids: ["one"] }]);
  expect(text()).toContain("The gate is blue.");
  expect(host.querySelector<HTMLInputElement>("article input[type=checkbox]")!.checked).toBe(false);
  expect(sent("lines-forget")).toEqual([]);
});
