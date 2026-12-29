// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory panel M3 (design memory-files-2, 2.1, 2.2, 4 and 5): search as you type, the filter button, All details. The real workspace pane.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => (globalThis as any).panelStore);
import * as fixture from "./memory-panel/panel-fixture";
const { button, dispatched, key, note, open, press, refusal, reset, row, rowIds, rows, search, select, sent, server, status, surface, text, type, unmount, wait } = fixture;

beforeEach(() => { vi.resetModules(); reset(); });
afterEach(unmount);
const lists = () => sent("list").map(({ action: _action, pinnedFirst: _first, ...rest }) => rest).filter(body => !body.kinds);
const settle = () => wait(260);

describe("M3: search as you type", () => {
  it("asks once typing settles, with no button to press, and marks the words found", async () => {
    server.on.list = body => ({ records: body.query ? [row("a", { text: "Never send an invoice first." })] : [row("a"), row("b")], matchCountLabel: "1", scopeIds: null });
    await open();
    const before = lists().length;
    await type(search(), "inv"); await type(search(), "invoice"); await settle();
    expect(lists().slice(before)).toEqual([{ query: "invoice", botId: "sable" }]);
    expect(text()).toContain("1 match for “invoice”");
    expect(rows()[0]!.querySelector("mark")?.textContent).toBe("invoice");
  });
  it("a late answer to earlier words never replaces the newer one, and its request is ended", async () => {
    const late: Array<{ signal?: AbortSignal; answer: () => void }> = [];
    server.on.list = (body, init) => body.query === "old" ? new Promise(resolve => late.push({ signal: init?.signal, answer: () => resolve({ records: [row("old")], scopeIds: null }) })) : { records: [row(body.query ? "new" : "first")], scopeIds: null };
    await open();
    await type(search(), "old"); await settle();
    await type(search(), "new"); await settle();
    expect(late[0]!.signal?.aborted).toBe(true);
    late[0]!.answer(); await wait();
    expect(rowIds()).toEqual(["new"]);
  });
  it("finding nothing offers the put away and replaced ones, and sends today's request for them", async () => {
    server.on.list = body => ({ records: body.query ? [] : [row("a")], scopeIds: null, matchCountLabel: "0" });
    await open();
    await type(search(), "holiday"); await settle();
    expect(text()).toContain("Nothing current mentions “holiday”.");
    await press("Look in put away and replaced too");
    expect(lists().at(-1)).toEqual({ query: "holiday", botId: "sable", view: "search" });
  });
  it("Cmd F and a letter typed on a row go to the search; Backspace and Delete on a row do nothing", async () => {
    server.on.list = () => ({ records: [row("a"), row("b")], scopeIds: null });
    await open();
    rows()[0]!.focus();
    await key(rows()[0]!, "ArrowDown"); expect(document.activeElement).toBe(rows()[1]);
    await key(rows()[1]!, "Home"); expect(document.activeElement).toBe(rows()[0]);
    const asked = server.sent.length;
    await key(rows()[0]!, "Backspace"); await key(rows()[0]!, "Delete"); await settle();
    expect(server.sent.length).toBe(asked);
    await key(rows()[0]!, "f", { metaKey: true }); expect(document.activeElement).toBe(search());
    rows()[0]!.focus(); await key(rows()[0]!, "h"); expect(search().value).toBe("h");
  });
});

describe("M3: the filter button and All details", () => {
  it("each choice under Show and From is one request the route already takes", async () => {
    server.on.list = () => ({ records: [row("a")], scopeIds: ["scope-sable"] });
    await open();
    await press("Show: Current. Change"); await press("Put away");
    expect(lists().at(-1)).toEqual({ botId: "sable", state: "archived" });
    await press("Show: Put away. Change"); await press("Only this chat");
    expect(lists().at(-1)).toEqual({ botId: "sable", state: "archived", threadId: "task" });
    await press("Back to plain memories");
    await press("Show: Current. Change");
    expect(button("Moss")).toBeUndefined();
    const choose = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Choose"))!;
    await fixture.press(choose.textContent!);
    expect(button("Moss")).toBeUndefined(); // not one of this bot's audiences: the server would refuse it
    await press("Sable's own memory");
    expect(lists().at(-1)).toEqual({ botId: "sable", scopeId: "scope-sable" });
  });
  it("All details sends today's request, shows state, origin and where each is kept, and is remembered for this window", async () => {
    server.on.list = body => ({ records: body.view ? [row("a"), note("n"), row("w", { state: "candidate", assertion: "assistant-inference" }), row("p", { validTo: 1 })] : [row("a")], scopeIds: null });
    await open();
    await press("Show: Current. Change");
    await fixture.press([...document.querySelectorAll('[role="menuitemcheckbox"]')][0]!.textContent!);
    expect(lists().at(-1)).toEqual({ botId: "sable", view: "search" });
    const words = rows().map(item => item.textContent);
    expect(words[0]).toContain("Current · You said this · Sable's own memory");
    expect(words[1]).toContain("Working note · Current");
    expect(words[2]).toContain("Waiting for you · Sable worked this out");
    expect(words[3]).toContain("Past · ");
    const show = document.querySelector<HTMLSelectElement>('select[aria-label="Show"]')!;
    expect([...show.options].map(option => option.value)).toEqual(["", "candidate", "active", "archived", "superseded", "deleted"]);
    await unmount(); server.sent = []; await open();
    expect(lists()[0]).toEqual({ botId: "sable", view: "search" });
  });
  it("a notebook change can be reviewed and tracking stopped without another view", async () => {
    let links = [{ id: "link", selection: { kind: "bot", botId: "moss" }, error: "MEMORY_IMPORT_REVIEW_CONFLICT" }];
    server.on["import-review-list"] = () => ({ links });
    server.on["import-stop-tracking"] = () => { links = []; return {}; };
    await open();
    expect(text()).toContain("1 notebook change to check"); expect(text()).toContain("Moss's notebook was changed outside Murage");
    await press("Review the change");
    expect(dispatched.at(-1)).toMatchObject({ type: "toggleAppSettings", section: "memory", anchor: "memory-import-heading" });
    await press("Stop tracking");
    expect(sent("import-stop-tracking")).toEqual([{ action: "import-stop-tracking", id: "link" }]);
    expect(text()).not.toContain("notebook change");
  });
});

describe("M3: what is said is so", () => {
  it("an empty list with working notes says so; nothing kept is claimed only when nothing is", async () => {
    server.on.list = body => ({ records: body.view || body.kinds ? [note("n")] : [], scopeIds: null });
    await open();
    expect(text()).toContain("Sable has working notes from your chats. Working notes hidden.");
    await press("Show"); expect(rowIds()).toEqual(["n"]);
    await unmount(); reset(); await open();
    expect(text()).toContain("Sable hasn't kept anything yet");
  });
  it("a plain list says at its end that working notes are hidden, only when there are some", async () => {
    server.on.list = body => ({ records: body.kinds ? [note("n")] : [row("a")], scopeIds: null });
    await open(); expect(text()).toContain("Working notes hidden.");
    await unmount(); reset(); server.on.list = body => ({ records: body.kinds ? [] : [row("a")], scopeIds: null });
    await open(); expect(text()).not.toContain("Working notes hidden.");
  });
  it("a failed read says nothing was changed and can be tried again", async () => {
    server.on.list = () => { throw refusal(500, "x"); };
    await open(); expect(text()).toContain("Memory didn't load"); expect(text()).not.toContain("hasn't kept");
    server.on.list = () => ({ records: [row("a")], scopeIds: null });
    await press("Try again"); expect(rowIds()).toEqual(["a"]);
  });
  it.each([
    ["learning", {}, "Sable learns as you talk"],
    ["off", { mode: "off", capture: "off", recall: "off" }, "Memory is off"],
    ["paused for this bot", { learning: { ...fixture.learning, settings: { ...fixture.learning.settings, botsPaused: ["sable"] } } }, "Learning is paused for Sable"],
    ["held", { held: true, capture: "off" }, "Sable isn't learning right now"],
    ["month used up", { learning: { ...fixture.learning, ceiling: { input: 1, output: 1, paused: true } } }, "Sable isn't learning right now"],
  ])("the foot line is true when %s", async (_name, over, words) => {
    server.status = status(over); await open();
    expect(document.querySelector("footer")!.textContent).toContain(words);
  });
  it("another bot's rows are gone before its own answer comes", async () => {
    server.on.list = body => body.botId === "moss" ? new Promise(() => undefined) : { records: [row("sable-only")], scopeIds: null };
    await open(); expect(rowIds()).toEqual(["sable-only"]);
    await select("moss"); await wait();
    expect(rowIds()).toEqual([]);
  });
});

describe("M3: each kind of caller gets what it gets today", () => {
  const filled = () => { server.on.list = () => ({ records: [row("secret")], scopeIds: null }); };
  it.each([["the computer", { surface: "desktop", computer: true }], ["the Cloud owner's phone", { surface: "desktop", computer: false }]])("%s sees the list", async (_name, answer) => {
    surface(answer); filled(); await open(); expect(rowIds()).toEqual(["secret"]);
  });
  it("a chat-only browser asks for nothing and sees no row", async () => {
    surface({ surface: "remote" }); filled(); await open();
    expect(server.sent).toEqual([]); expect(text()).not.toContain("secret"); expect(text()).toContain("Memory is managed in the Murage app on your computer.");
  });
  it.each([403, 404])("a guest the server refuses with %i sees one sentence, no rows, counts or names of memories", async code => {
    server.status = refusal(code, "no") as never; for (const action of ["list", "waiting-list", "waiting-summary", "import-review-list", "notes-list"]) server.on[action] = () => { throw refusal(code, "no"); };
    await open();
    expect(text()).toContain("Memory is managed in the Murage app on your computer."); expect(rows()).toEqual([]); expect(document.querySelector("footer")).toBeNull();
  });
});

it("O1 clears the last search from the first keystroke through the pending answer", async () => {
  server.on.list = body => body.query === "new" ? new Promise(() => {}) : { records: [row("old")], matchCountLabel: "1" };
  await open(); await type(search(), "old"); await settle();
  expect(rowIds()).toEqual(["old"]);
  await type(search(), "new"); const during = rowIds(); await settle();
  expect([during, rowIds(), text().includes("Loading"), text().includes("1 match")]).toEqual([[], [], true, false]);
});
it("O2 offers Show more after five empty search pages", async () => {
  server.on.list = body => !body.query ? { records: [] } : body.cursor === "5" ? { records: [row("last")] } : { records: [], nextCursor: String(Number(body.cursor ?? 0) + 1) };
  await open(); await type(search(), "last"); await settle();
  expect([!!button("Show more"), text().includes("Nothing current")]).toEqual([true, false]);
  await press("Show more"); expect(rowIds()).toEqual(["last"]);
});

it("R4 dropped proposal in All details", async () => {
  server.on.list = () => ({ records: [row("closed", { state: "superseded", text: "" })] });
  await open(); await press("Show: Current. Change");
  await press(document.querySelector('[role="menuitemcheckbox"]')!.textContent!); await settle();
  expect(rows().map(entry => entry.textContent?.includes("Not kept."))).toEqual([true]);
});

it.each(["Important", "Recent"])("Show %s uses the selected view and keeps both page directions", async label => {
  server.on.list = body => body.cursor ? { records: [row("second")] } : { records: [row("first")], nextCursor: "two" };
  await open();
  await press("Show: Current. Change");
  expect(button(label)).toBeDefined();
  await press(label);
  expect(lists().at(-1)).toEqual({ botId: "sable", view: label.toLowerCase() });
  await press("Next page");
  expect(text()).toContain("Page 2");
  expect([rowIds(), lists().at(-1)]).toEqual([["second"], { botId: "sable", view: label.toLowerCase(), cursor: "two" }]);
  await press("Previous page");
  expect([rowIds(), lists().at(-1)]).toEqual([["first"], { botId: "sable", view: label.toLowerCase() }]);
});

it("the panel still opens workspace memory settings without changing a bot", async () => {
  await open();
  await press("Reload and help");
  expect(button("Open workspace memory settings")).toBeDefined();
  await press("Open workspace memory settings");
  expect(dispatched.at(-1)).toMatchObject({ type: "toggleAppSettings", open: true, section: "memory" });
});
