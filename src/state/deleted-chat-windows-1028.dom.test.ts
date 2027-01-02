// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A chat is deleted in another window while this one still has something of it: an answer on its way, a page it kept, a row outside the part
// of the list it loaded, a draft. The real store, composer and drafts, with the frames the server sends (server/step-detail-api.test.ts has
// the server's side).
import { act } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness } from "../testing/dom-harness";
import { A, browser, deferred, flush } from "../testing/account-drafts";

let device: ReturnType<typeof browser>, restore: () => void, answers: Array<ReturnType<typeof deferred<Response>>>;
beforeAll(() => {
  restore = installDOMHarness();
  HTMLElement.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); device = browser(); answers = [];
  const rest = fetch;
  // every switch of the open chat waits for the test's own answer
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST" || !/\/tasks\/[\w-]+\?messages=/.test(String(input))) return rest(input, init);
    const answer = deferred<Response>(); answers.push(answer); return answer.promise;
  });
});
afterEach(() => {
  cleanup(); device.dispose();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

const SAID = "the harbour plan";
const task = (threadId: string, createdAt: number) => ({ threadId, createdAt, title: `chat ${threadId}` });
/** The bot as the server has it: `total` chats, of which it sends the two newest. */
const bot = (tasks: string[], total: number, threadId = "main") =>
  ({ id: "blue", name: "Blue", threadId, modelSelection: { instanceId: "engine" }, tasks: tasks.map((id, i) => task(id, 100 - i)), tasksTotal: total });
const said = { id: "said", at: 2, kind: "text", role: "bot", text: SAID, parentId: null };
type Page = Awaited<ReturnType<typeof device.open>>;
const answer = async (body: object) => { answers.shift()!.resolve(Response.json(body)); await flush(100); };
const switchTo = async (page: Page, threadId: string) => { act(() => page.dispatch({ type: "switchTask", botId: "blue", threadId })); await flush(); };
const seen = (page: Page) => ({ open: page.held().state.bots[0]!.threadId, page: document.body.textContent!.includes(SAID), store: JSON.stringify(page.held()).includes(SAID) });
const STAYS = { open: "main", page: false, store: false };

for (const [where, total] of [["in", 2], ["outside", 60]] as const) {
  it(`an answer that was still on its way for a chat ${where} the loaded list shows nothing of it`, async () => {
    const page = await device.open(A), list = where === "in" ? ["main", "old"] : ["main", "next"];
    await page.frame({ kind: "bot", bot: bot(list, total) });
    await switchTo(page, "old");
    expect(answers, "setup: asked").toHaveLength(1);
    await page.frame({ kind: "thread.deleted", threadId: "old" });
    await page.frame({ kind: "bot", bot: bot(where === "in" ? ["main"] : list, total - 1) });
    await answer({ bot: { ...bot(list, total, "old"), messages: [said], hasMore: false } });
    expect(seen(page)).toEqual(STAYS);
  });
}

it("a kept page of it is not opened again, though the list does not say that the chat is gone", async () => {
  const page = await device.open(A), list = ["main", "next"];
  await page.frame({ kind: "bot", bot: bot(list, 60) });
  await switchTo(page, "old"); await answer({ bot: { ...bot(list, 60, "old"), messages: [said], hasMore: false } });
  expect(seen(page), "setup: it was open").toEqual({ open: "old", page: true, store: true });
  await switchTo(page, "main"); await answer({ bot: { ...bot(list, 60), messages: [], hasMore: false } });
  await switchTo(page, "old");
  expect(seen(page), "setup: it opens from the kept page").toEqual({ open: "old", page: true, store: true });
  await answer({ bot: { ...bot(list, 60, "old"), messages: [said], hasMore: false } });
  await switchTo(page, "main"); await answer({ bot: { ...bot(list, 60), messages: [], hasMore: false } });

  await page.frame({ kind: "thread.deleted", threadId: "old" });
  await page.frame({ kind: "bot", bot: bot(list, 59) });
  await switchTo(page, "old");
  expect(seen(page)).toEqual(STAYS);
});

it("a window that shows it leaves it, also when the list was too long to say so", async () => {
  const page = await device.open(A), list = ["main", "next"];
  await page.frame({ kind: "bot", bot: bot(list, 60) });
  await switchTo(page, "old"); await answer({ bot: { ...bot(list, 60, "old"), messages: [said], hasMore: false } });
  await page.frame({ kind: "thread.deleted", threadId: "old" });
  // another chat was made meanwhile, so the count is the same
  await page.frame({ kind: "bot", bot: bot(list, 60) });
  expect(seen(page)).toEqual(STAYS);
});

it("one that was on screen when it went is not opened again from the page this window kept on leaving it", async () => {
  const page = await device.open(A), list = ["main", "next"];
  await page.frame({ kind: "bot", bot: bot(list, 60) });
  await switchTo(page, "old"); await answer({ bot: { ...bot(list, 60, "old"), messages: [said], hasMore: false } });
  await page.frame({ kind: "thread.deleted", threadId: "old" });
  await switchTo(page, "main"); await answer({ bot: { ...bot(list, 60), messages: [], hasMore: false } });
  await switchTo(page, "old");
  expect(seen(page)).toEqual(STAYS);
});

it("a room's older chat leaves the rows this window had fetched, and a late page of the list does not bring its title back", async () => {
  const page = await device.open(A), old = task("room-old", 1);
  const room = { id: "green", name: "Green", threadId: "other", memberIds: ["blue"], tasks: [task("other", 100)], tasksOlder: "100:other" };
  const titles = () => JSON.stringify(page.held().state.groups).includes("chat room-old");
  await page.frame({ kind: "group", group: { ...room, tasksTotal: 60 } });
  act(() => page.dispatch({ type: "tasksFetched", owner: "group", id: "green", tasks: [old] } as never));
  expect(titles(), "setup: listed").toBe(true);
  await page.frame({ kind: "thread.deleted", threadId: "room-old" });
  await page.frame({ kind: "group", group: { ...room, tasksTotal: 59 } });
  expect(titles()).toBe(false);
  act(() => page.dispatch({ type: "tasksFetched", owner: "group", id: "green", tasks: [old] } as never));
  expect(titles()).toBe(false);
});

it("a bot's older chat leaves the rows too, though another chat was made meanwhile and the count is the same", async () => {
  const page = await device.open(A), titles = () => JSON.stringify(page.held().state.bots).includes("chat old");
  await page.frame({ kind: "bot", bot: bot(["main", "old"], 60) });
  await page.frame({ kind: "bot", bot: bot(["main", "next"], 60) });
  expect(titles(), "setup: a row that only left the window stays").toBe(true);
  await page.frame({ kind: "thread.deleted", threadId: "old" });
  await page.frame({ kind: "bot", bot: bot(["main", "newer"], 60) });
  expect([titles(), JSON.stringify(page.held().state.bots).includes("chat next")]).toEqual([false, true]);
});

it("what was typed for it goes, what was typed for the chat that stays does not", async () => {
  const page = await device.open(A);
  await page.type("for the chat that stays");
  page.drafts.setComposerDraftText("bot:blue:old", "for the chat that goes"); await flush(1_000);
  const kept = () => ["stays", "goes"].filter((one) => JSON.stringify({ ...localStorage }).includes(`for the chat that ${one}`));
  expect(kept(), "setup: both are saved").toEqual(["stays", "goes"]);
  await page.frame({ kind: "thread.deleted", threadId: "old" });
  await flush(1_000);
  expect([kept(), page.text()]).toEqual([["stays"], "for the chat that stays"]);
});

it("Stop retracts just the temporary notice in an open room", async () => {
  const page = await device.open(A), threadId = "room-main";
  const group = { id: "green", name: "Green", threadId, memberIds: ["blue"], tasks: [task(threadId, 100)], messages: [said], hasMore: false };
  await page.frame({ kind: "group", group });
  const notice = { id: "temporary", parentId: said.id, kind: "activity", role: "bot", at: 3, tool: { name: "error: out of space", ok: false } };
  await page.frame({ kind: "message", threadId, message: notice });
  await page.frame({ kind: "message", threadId, message: { ...said, at: 4, id: "later", parentId: notice.id } });
  const rows = () => page.held().state.groups.find(g => g.id === group.id)?.messages.map(m => [m.id, m.parentId]);
  expect(rows()).toEqual([[said.id, null], [notice.id, said.id], ["later", notice.id]]);
  await page.frame({ kind: "message.retracted", threadId, messageId: notice.id });
  expect(rows()).toEqual([[said.id, null], ["later", said.id]]);
});
