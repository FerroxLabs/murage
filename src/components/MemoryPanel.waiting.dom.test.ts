// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory panel M6 (design memory-files-2, 2.5, 2.6, 2.8): what waits for the owner's OK. The real workspace pane; review answers follow server/memory/review.ts.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkReloadedText, draftCases, tryDraftSave } from "@/testing/memory-drafts";

vi.mock("@/state/store", () => (globalThis as any).panelStore);
import { button, host, key, open, press, refusal, reset, row, rowIds, search, sent, server, settled, status, text, type, unmount, wait } from "./memory-panel/panel-fixture";

let revision = 0;
let items: Array<Record<string, any>> = [];
const item = (id: string, over: Record<string, unknown> = {}) => ({ id, version: 1, text: `${id} words`, group: "one-by-one", rank: 1, reasons: ["sensitive-money"], origin: "bot-worked-out", at: Date.now(), later: false, scopeLabel: "Sable", ...over });
const summary = () => { const waiting = items.filter(entry => !entry.later).length, later = items.length - waiting, everyday = items.filter(entry => !entry.later && entry.group === "everyday").length; return { subjects: waiting || later ? [{ kind: "bot", id: "sable", name: "Sable", waiting, later, everyday }] : [], total: waiting, later, boot: "b", revision: ++revision }; };
const take = (id: string) => { items = items.filter(entry => entry.id !== id); };
const decided = (body: any, result: Record<string, unknown> = {}) => { if (!items.some(entry => entry.id === body.id && entry.version === body.version)) throw refusal(409, "MEMORY_VERSION_CONFLICT"); take(body.id); return { result: { status: "kept", id: body.id, version: body.version, ...result }, summary: summary() }; };
beforeEach(() => {
  vi.resetModules(); reset(); items = [];
  server.on["waiting-summary"] = summary;
  server.on["waiting-list"] = body => ({ items: items.filter(entry => entry.later === (body.tab === "later")), summary: summary() });
  server.on["review-keep"] = body => decided(body); server.on["review-edit"] = body => decided(body, { version: body.version + 1 }); server.on["review-drop"] = body => decided(body);
  server.on["review-later"] = body => { items.find(entry => entry.id === body.id)!.later = true; return { summary: summary() }; };
  server.on["review-back"] = body => { items.find(entry => entry.id === body.id)!.later = false; return { summary: summary() }; };
});
afterEach(unmount);
const block = () => host.querySelector<HTMLElement>('section[aria-label^="Waiting for you"]')!;
const shown = () => [...host.querySelectorAll<HTMLElement>("[data-memory-item]")].map(entry => entry.dataset.memoryItem);
const box = () => host.querySelector("textarea")!;

it("no block when nothing waits; one item and See all when something does; the block stays for Later alone", async () => {
  await open(); expect(block()).toBeNull();
  await unmount(); items = [item("a"), item("b"), item("c", { later: true })]; await open();
  expect(block().textContent).toContain("2 waiting for your OK"); expect(shown()).toEqual(["a"]); expect(text()).toContain("About money, so Sable asks you first.");
  await press("See all 2"); expect(shown()).toEqual(["a", "b"]); expect(rowIds()).toEqual([]); // the block has the panel to itself
  await press("Later 1"); expect(shown()).toEqual(["c"]); await press("Back to waiting: c words"); await settled(); expect(text()).toContain("Back in Waiting for you.");
  await unmount(); items = [item("c", { later: true })]; await open();
  expect(block().textContent).toContain("1 in Later"); await press("See all 1"); await settled(); expect(shown()).toEqual(["c"]);
});
it("Keep says the bot uses it only while it does, and Undo tells which of the two things happened", async () => {
  items = [item("a"), item("b")]; server.on["review-undo"] = body => { items.push(item(body.id)); return { result: { status: "waiting" }, summary: summary() }; };
  await open(); await press("Keep: a words"); await settled(); expect(text()).toContain("Kept. Sable uses it from now on.");
  await press("Undo"); await settled(); expect(text()).toContain("Back in Waiting for you.");
  server.on["review-undo"] = () => ({ result: { status: "archived" }, summary: summary() });
  await press("Keep: b words"); await settled(); await press("Undo"); await settled(); expect(text()).toContain("This couldn't go back to waiting, so it was put away instead.");
  await unmount(); items = [item("a")]; server.status = status({ recall: "off" }); await open(); await press("Keep: a words"); await settled();
  expect(text()).toContain("Kept."); expect(text()).not.toContain("from now on");
});
it("IME Escape keeps a waiting edit open until an ordinary Escape", async () => {
  items = [item("a")]; await open(); await press("Change: a words");
  const editor = box();
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    await key(editor, "Escape", composition);
    expect(box() === editor).toBe(true);
  }
  await key(editor, "Escape");
  expect(box()).toBeNull();
});

it("Change keeps the typed words in the box until the server has taken them", async () => {
  items = [item("a")]; const real = server.on["review-edit"]!;
  server.on["review-edit"] = () => { throw refusal(500, "x"); };
  await open(); await press("Change: a words"); await type(box(), "My better words"); await press("Save and keep"); await settled();
  expect(box().value).toBe("My better words"); expect(shown()).toEqual(["a"]); expect(host.querySelector('[role="alert"]')?.textContent).toContain("Your words are still here.");
  server.on["review-edit"] = real; await press("Save and keep"); await settled();
  const [first, second] = sent("review-edit"); expect(second).toEqual(first); // the same press again, so a save whose answer was lost is found, not done twice
  expect(box()).toBeNull(); expect(text()).toContain("Kept.");
});
it("decided in another window while typing: the words are still there and nothing is overwritten", async () => {
  items = [item("a")]; await open(); await press("Change: a words"); await type(box(), "Half a thought"); take("a");
  await press("Save and keep"); await settled(); expect(box().value).toBe("Half a thought"); expect(text()).toContain("Not saved. Your words are still here.");
  await press("Cancel"); await settled(); expect(shown()).toEqual([]);
});
it("answering another item leaves the words being typed alone", async () => {
  items = [item("a"), item("b")]; await open(); await press("See all 2"); await press("Change: a words"); await type(box(), "Half a thought");
  await press("Don't keep: b words"); await settled(); expect(box().value).toBe("Half a thought");
});
it("a correction of a pinned memory needs a choice for the pin, for Keep and for Change, and sends it", async () => {
  const pinned = { reasons: ["replaces-pinned"], correction: { targetText: "Old words", targetPinned: true } };
  items = [item("a", pinned)]; await open(); expect(text()).toContain("Old words"); expect(button("Keep: a words")).toHaveProperty("disabled", true);
  await act(async () => host.querySelector<HTMLInputElement>('input[value="transfer"]')!.click()); await press("Keep: a words"); expect(sent("review-keep")[0]).toMatchObject({ id: "a", correctionPin: "transfer" });
  await unmount(); items = [item("a", pinned)]; await open(); await press("Change: a words"); await type(box(), "Newer"); expect(button("Save and keep")).toHaveProperty("disabled", true);
  await act(async () => host.querySelector<HTMLInputElement>('input[value="unpin"]')!.click()); await press("Save and keep"); await settled(); expect(sent("review-edit")[0]).toMatchObject({ text: "Newer", keep: true, correctionPin: "unpin" });
});
it("Keep the everyday ones names what was kept and leaves the rest", async () => {
  items = [item("a", { group: "everyday", rank: 2, reasons: [] }), item("b", { group: "everyday", rank: 2, reasons: [] }), item("c")];
  server.on["review-keep-all"] = () => { take("a"); return { results: [{ id: "a", version: 1, status: "kept" }, { id: "b", version: 1, status: "changed" }], summary: summary() }; };
  await open(); await press("See all 3"); await press("Keep the 2 everyday ones"); await settled();
  expect(sent("review-keep-all")[0]!.items).toEqual([{ id: "a", version: 1 }, { id: "b", version: 1 }]); expect(text()).toContain("1 kept. 1 changed while you were looking, so it is still here."); expect(shown()).toEqual(["c", "b"].sort((x, y) => shown().indexOf(x) - shown().indexOf(y)));
});
it("Why this? opens the sources in place", async () => {
  items = [item("a")]; server.on["waiting-sources"] = () => ({ sources: [{ where: { kind: "chat", name: "Sable" }, who: "you", at: null, excerpt: "We moved the account." }] });
  await open(); await press("Why this?: a words"); await settled(); expect(text()).toContain('From your chat with Sable: "We moved the account."'); expect(text()).toContain("Used in your chats with Sable."); await press("Hide: a words"); expect(text()).not.toContain("We moved the account.");
});
it("no answer to a Keep never says nothing was changed, and the list is read again", async () => {
  items = [item("a")]; server.on["review-keep"] = () => { take("a"); throw new TypeError("Failed to fetch"); };
  server.on.list = body => ({ records: body.kinds ? [] : [row("m")], scopeIds: null });
  await open(); await press("Keep: a words"); await settled(); expect(text()).toContain("Murage didn't hear back."); expect(text()).not.toMatch(/nothing (was|has been) changed/i); expect(shown()).toEqual([]); expect(rowIds()).toEqual(["m"]);
});
it("what arrives while the list is open is one line, nothing moves until it is asked for", async () => {
  items = [item("a")]; await open(); items.push(item("b"));
  const { applyWaitingFrame } = await import("@/lib/memory-review");
  await act(async () => applyWaitingFrame({ botId: "sable", waiting: 2, total: 2, revision: ++revision, boot: "b" }));
  expect(text()).toContain("1 new."); expect(shown()).toEqual(["a"]); await press("Show"); await settled(); await press("See all 2"); expect(shown()).toEqual(["a", "b"]);
});
it("a search or All details puts the block out of sight and keeps the words being typed", async () => {
  items = [item("a")]; await open(); await press("Change: a words"); await type(box(), "Half a thought");
  await type(search(), "m"); await wait(260); await settled(); expect(host.querySelector('[data-testid="memory-waiting"]')!.classList.contains("hidden")).toBe(true);
  await type(search(), ""); await wait(60); await settled(); expect(host.querySelector('[data-testid="memory-waiting"]')!.classList.contains("hidden")).toBe(false); expect(box().value).toBe("Half a thought");
});

it("Undo takes the kept row out of Current again", async () => {
  items = [item("a")];
  server.on.list = body => ({ records: body.kinds || items.length ? [] : [row("a")] });
  server.on["review-undo"] = () => { items = [item("a")]; return { result: { status: "waiting" }, summary: summary() }; };
  await open(); await press("Keep: a words"); await settled();
  expect(rowIds()).toEqual(["a"]);
  await press("Undo"); await settled();
  expect(rowIds()).toEqual([]);
});

it.each(["Keep", "Later"])("O3 lost Undo of %s reads back its version and restores waiting", async action => {
  items = [item("a")];
  const undo = action === "Keep" ? "review-undo" : "review-back";
  server.on[undo] = () => { items = [item("a")]; throw new TypeError("Failed to fetch"); };
  server.on.inspect = () => ({ record: row("a", { state: "candidate" }), later: false });
  await open(); await press(action + ": a words"); await press("Undo"); await settled();
  expect([sent(undo)[0].version, sent("inspect").map(b => b.id), shown(), text().includes("Back in Waiting for you."), /nothing has been changed/i.test(text())]).toEqual([1, ["a"], ["a"], true, false]);
});
it("A9 partial batch Undo shows the returned and still kept counts", async () => {
  items = ["a", "b"].map(id => item(id, { group: "everyday", reasons: [] }));
  server.on["review-keep-all"] = body => { items = []; return { summary: summary(), results: body.items.map((entry: object) => ({ ...entry, status: "kept" })) }; };
  server.on["review-undo"] = body => {
    if (body.id === "b") throw new TypeError("Failed to fetch");
    items.push(item("a")); return { result: { status: "waiting" }, summary: summary() };
  };
  server.on.inspect = body => ({ record: row(body.id) });
  await open(); await press("See all 2"); await press("Keep the 2 everyday ones"); await press("Undo"); await settled();
  expect([sent("inspect").map(b => b.id), shown(), text().includes("Waiting for you · 1"), text().includes("Current · 1"), /nothing has been changed/i.test(text())]).toEqual([["b"], ["a"], true, true, false]);
});
it("a review continuation belongs to its original tab", async () => {
  items = [item("a"), item("b"), item("c", { later: true })];
  let finish!: () => void;
  server.on["waiting-list"] = body => body.cursor ? new Promise(resolve => { finish = () => resolve({ items: [item("b")], nextCursor: "stale" }); })
    : { items: [items[body.tab === "later" ? 2 : 0]], nextCursor: body.tab === "later" ? undefined : "more", summary: summary() };
  await open(); await press("See all 2"); await press("Show more"); await press("Later 1"); await act(async () => finish());
  expect(button("Show more")).toBeUndefined();
});
it("a lost review edit reads the new version and retires the saved draft", async () => {
  items = [item("a")];
  server.on["review-edit"] = () => { take("a"); throw new TypeError("Failed to fetch"); };
  server.on.inspect = body => ({ record: row(body.id, { version: body.version, state: body.version === 1 ? "superseded" : "active", text: body.version === 2 ? "Updated" : "" }) });
  await open(); await press("Change: a words"); await type(box(), "Updated"); await press("Save and keep");
  expect([sent("inspect").some(body => body.version === 2), !!box(), text().includes("Kept.")]).toEqual([true, false, true]);
});
it("an unreadable Undo is unknown and still refreshes the list", async () => {
  items = [item("a")];
  server.on["review-undo"] = server.on.inspect = () => { throw new TypeError("Failed to fetch"); };
  await open(); await press("Keep: a words"); const before = sent("waiting-list").length; await press("Undo");
  expect([sent("waiting-list").length > before, text().includes("Murage didn't hear back."), /nothing has been changed/i.test(text())]).toEqual([true, true, false]);
});
it("a lost Later reads the placement, not just candidate state", async () => {
  items = [item("a")];
  server.on["review-later"] = () => { items = [item("a", { later: true })]; throw new TypeError("Failed to fetch"); };
  server.on.inspect = () => ({ record: row("a", { state: "candidate" }), later: true });
  await open(); await press("Later: a words");
  expect(sent("inspect")).toEqual([{ action: "inspect", id: "a", version: 1 }]);
  expect(host.querySelector('[data-testid="memory-waiting"] [role="status"]')?.textContent).toBe("Later");
});

it.each([false, true])("R3 waiting draft survives Later and a partial page (%s)", async paged => {
  items = [item("a"), item("b"), item("c", { later: true })];
  const list = server.on["waiting-list"]!;
  if (paged) server.on["waiting-list"] = body => body.tab === "later" ? list(body)
    : { items: [items[body.cursor ? 1 : 0]], nextCursor: body.cursor ? undefined : "more", summary: summary() };
  await open(); await press("See all 2"); if (paged) await press("Show more");
  await press("Change: b words"); await type(box(), "Still typing");
  await press("Later 1"); await press("Waiting 2"); if (paged) await press("Show more");
  expect([shown(), box()?.value]).toEqual([["a", "b"], "Still typing"]);
});

it("R3 lost Drop is not Forget", async () => {
  items = [item("a")];
  server.on["review-drop"] = () => { take("a"); throw new TypeError("offline"); };
  server.on.inspect = () => ({ record: row("a", { state: "superseded", text: "" }) });
  await open(); await press("Don't keep: a words"); await settled();
  expect([shown(), text().includes("Not kept."), text().includes("Forgotten")]).toEqual([[], true, false]);
});

it("R3 refused Later Keep explains why", async () => {
  items = [item("a", { later: true })];
  server.on["review-keep"] = () => { throw refusal(409, "MEMORY_PIN_BUDGET"); };
  server.on.inspect = () => ({ record: row("a", { state: "candidate" }), later: true });
  await open(); await press("See all 1"); await press("Keep: a words"); await settled();
  expect(text()).toContain("Unpin or shorten");
});

it("R6 waiting replacement keeps the opening version until conflict", async () => {
  items = [item("a"), item("b", { later: true })];
  await open(); await press("See all 1"); await press("Change: a words"); await type(box(), "Old draft");
  await press("Later 1"); items[0] = item("a", { version: 2, text: "Other proposal" });
  await press("Waiting 1");
  expect([box()?.value, text().includes("Other proposal"), text().includes("This changed while you were looking.")]).toEqual(["Old draft", true, false]);
  await press("Save and keep"); await settled();
  expect(sent("review-edit")[0]).toMatchObject({ version: 1, text: "Old draft" });
  expect([box()?.value, text().includes("Other proposal"), text().includes("This changed while you were looking.")]).toEqual(["Old draft", true, true]);
  expect(box()?.readOnly).toBe(true);
  await press("Reload"); expect(box().value).toBe("Other proposal");
  await type(box(), "Old draft");
  await press("Save and keep"); await settled();
  const writes = sent("review-edit");
  expect(writes.map(body => [body.version, body.text])).toEqual([[1, "Old draft"], [2, "Old draft"]]);
  expect(writes[1].actionId).not.toBe(writes[0].actionId);
  expect(box()).toBeNull();
});

it.each([false, true])("R6 waiting refresh with typing %s", async typed => {
  items = [item("a", { text: "Paper\nGreen ink" }), item("b", { later: true })];
  await open(); await press("See all 1"); await press("Change: Paper\nGreen ink");
  if (typed) await type(box(), "White paper\nGreen ink");
  await press("Later 1"); items[0] = item("a", { version: 2, text: "Paper" });
  await press("Waiting 1");
  const words = typed ? "White paper\nGreen ink" : "Paper";
  expect(box()?.value).toBe(words);
  await press("Save and keep");
  expect(sent("review-edit")[0]).toMatchObject({ version: typed ? 1 : 2, text: words });
  if (typed) expect([box()?.value, box()?.readOnly]).toEqual([words, true]);
});

it.each([false, true])("R5 independent waiting answers lost %s", async lost => {
  items = [item("a"), item("b")];
  let finish!: () => void;
  server.on["review-edit"] = async body => {
    await new Promise<void>(resolve => { finish = resolve; });
    const answer = decided(body, { version: 2 });
    if (lost) throw new TypeError("offline");
    return answer;
  };
  server.on.inspect = () => ({ record: row("a", { version: 2, text: "First" }) });
  await open(); await press("See all 2"); await press("Change: a words"); await type(box(), "First"); await press("Save and keep");
  await press("Change: b words"); await type(host.querySelector<HTMLTextAreaElement>('[data-memory-item=b] textarea')!, "Second");
  await act(async () => finish()); await settled();
  expect([sent("review-edit").map(body => body.text), shown(), box()?.value, text().includes("Kept.")]).toEqual([["First"], ["b"], "Second", true]);
});

it("R5 Keep all skips the open correction", async () => {
  items = ["a", "b"].map(id => item(id, { group: "everyday", rank: 2, reasons: [] }));
  server.on["review-keep-all"] = body => {
    const results = body.items.map(({ id, version }: { id: string; version: number }) => { take(id); return { id, version, status: "kept" }; });
    return { results, summary: summary() };
  };
  await open(); await press("See all 2"); await press("Change: a words"); await type(box(), "My correction");
  await press("Keep the 2 everyday ones"); await settled();
  expect([sent("review-keep-all")[0]?.items, box()?.value, text().includes("Not saved. Your words are still here."), text().includes("1 kept.")]).toEqual([[{ id: "b", version: 1 }], "My correction", true, true]);
});

it.each(draftCases)("R7 waiting $path", async ({ original, draft, intermediate, current }) => {
  items = [item("a", { text: original }), item("b", { later: true })];
  server.on.inspect = () => ({ record: { ...items[0], state: "candidate" } });
  await open(); await press("See all 1"); await press("Change: " + original); await type(box(), draft);
  if (intermediate) {
    items[0] = item("a", { version: 2, text: intermediate });
    await press("Save and keep"); await settled();
  }
  await press("Later 1");
  const version = intermediate ? 3 : 2;
  items[0] = item("a", { version, text: current });
  await press("Waiting 1");
  await tryDraftSave(block(), "Save and keep"); await settled();
  expect([sent("review-edit").map(body => [body.version, body.text]), box()?.value, box()?.readOnly]).toEqual([[[1, draft]], draft, true]);
  expect(text()).toContain("This changed while you were looking.");
  await press("Reload");
  expect([box()?.value, box()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(host, draft);
  await type(box(), "New notes"); await press("Save and keep"); await settled();
  expect(sent("review-edit")[1]).toMatchObject({ version, text: "New notes" });
});
