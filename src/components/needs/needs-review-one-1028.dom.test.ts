// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's Review opens the request it was pressed on (1.0.28), by its own id: Today's rows, the store's way in and the real
// Needs you list, with two requests that read alike. And a closed row that hides what it would do offers no answer.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxItem, InboxPage } from "../../../shared/inbox";

const server = vi.hoisted(() => ({ failedReplies: [] as InboxItem[], items: [] as unknown[], projects: [] as unknown[], unread: false, slow: undefined as Promise<void> | undefined }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<Record<string, unknown>>()), useDesktopSurface: () => true }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const api = async (path: string) => {
    await Promise.resolve();
    if (path.startsWith("/api/inbox?")) {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page") ?? 0);
      return { failedReplies: server.failedReplies, items: server.items.slice(page * 25, (page + 1) * 25), projects: server.projects, total: server.items.length, unread: 0, decisions: server.items.length, questions: 0, page, pageSize: 25 };
    }
    const messages = path.match(/^\/api\/threads\/[^/]+\/messages\?around=([^&]+)/), thread = path.split("/")[3];
    if (messages) await server.slow;
    if (messages && server.unread) throw new Error("not answering");
    if (messages) return { messages: [{ id: messages[1], card: card(messages[1] === "same" ? `same in ${thread}` : messages[1]!) }] };
    return {};
  };
  return { ...real, api, useStoreIfAny: () => undefined };
});
const card = (id: string) => ({ title: "Approval needed", subtitle: `pay --invoice ${id}`, options: ["Allow", "Deny"], requestId: `req-${id}`, tool: "Bash", lowRisk: true, wants: "pay the open invoice" });
const { Inbox } = await import("../Inbox");
const { needsPageSummary } = await import("./NeedsYouPage");
const { reducer, initialState } = await import("@/state/store");

const AT = 1_790_000_000_000;
const item = (id: string, at: number, bulk?: InboxItem["bulk"]): InboxItem => ({
  id: `card:t:${id}`, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false, title: "Approval requested", summary: "",
  sourceLabel: "Petra · Books", botId: "petra", at: AT + at, read: true, snoozedUntil: null, duplicates: 1, toolKind: "command", ...(bulk ? { bulk } : {}), link: { threadId: "t", messageId: id },
});
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const show = async (initialItem?: string) => { await act(async () => root.render(createElement(Inbox, { door: true, initialView: "decisions", initialItem, onOpen: () => {} }))); await settle(); };
const row = (id: string) => document.querySelector<HTMLElement>(`li[data-needs-row="card:t:${id}"]`)!;
const press = async (name: string | RegExp) => {
  const button = [...document.querySelectorAll("button")].find((entry) => { const said = entry.getAttribute("aria-label") ?? entry.textContent ?? ""; return typeof name === "string" ? said === name : name.test(said); })!;
  await act(async () => button.click());
  await settle();
};
const openRows = () => [...document.querySelectorAll<HTMLElement>('li[data-open="true"]')].map((entry) => entry.dataset.needsRow);
/** What pressing Today's row for this item leaves in the store. */
const pressed = (id: string) => {
  let state = initialState;
  const page = { items: server.items, decisions: server.items.length } as InboxPage;
  needsPageSummary(page, AT, (item) => { state = reducer(state, { type: "showNeedsYou", item }); }).rows!.find((entry) => entry.id === id)!.open();
  return state;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.items = [item("a", 0, "pay"), item("b", 0, "pay"), item("c", 1, "ok")]; server.projects = []; server.unread = false; server.slow = undefined;
  server.failedReplies = [];
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

describe("Review opens its own request", () => {
  it.each(["a", "b"])("of two that read alike, %s opens itself, its command before its answer, with focus in it", async (id) => {
    const state = pressed(`card:t:${id}`);
    expect(state).toMatchObject({ activeView: "needs-you", needsYouTab: "decisions", needsYouItem: `card:t:${id}` });
    await show(state.needsYouItem);
    expect(openRows()).toEqual([`card:t:${id}`]);
    const text = row(id).textContent!;
    expect(text).toContain(`pay --invoice ${id}`);
    expect(text.indexOf(`pay --invoice ${id}`)).toBeLessThan(text.indexOf("Allow once"));
    expect(row(id).contains(document.activeElement)).toBe(true);
  });
  it("another press opens the other one, and the plain door opens none", async () => {
    await show("card:t:a");
    await show("card:t:b");
    expect(openRows()).toEqual(["card:t:b"]);
    expect(reducer(pressed("card:t:a"), { type: "showNeedsYou" }).needsYouItem).toBeUndefined();
  });
  it("shows its command and answer when the pointer already rests on the list before its card is read; the row beside it stays as it was", async () => {
    let land = () => {}; server.slow = new Promise((done) => { land = done; });
    await show("card:t:a");
    act(() => { row("c").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await settle();
    expect(row("a").textContent).not.toContain("Allow once");
    land();
    await settle();
    expect(row("a").textContent).toContain("pay --invoice a");
    expect(row("a").textContent).toContain("Allow once");
    // The hold itself still holds: a closed row gets no buttons under the pointer.
    expect(row("c").querySelectorAll("[data-needs-quick]")).toHaveLength(0);
  });
  it.each([["rests where the list came up", 0, true], ["was moved onto the list", 4, false]] as const)("a pointer that %s before the cards are read", async (_what, moved, answers) => {
    let land = () => {}; server.slow = new Promise((done) => { land = done; });
    await show();
    act(() => { row("c").dispatchEvent(Object.defineProperties(new MouseEvent("mouseover", { bubbles: true }), { movementX: { value: moved }, movementY: { value: 0 } })); });
    await settle();
    land();
    await settle();
    expect(row("c").querySelectorAll("[data-needs-quick]").length > 0, "the row has its answers").toBe(answers);
  });
  it.each([["stays at rest", false], ["then moves within the same row", true]] as const)("two slow requests from one bot come up under a pointer that %s: nothing comes under a pointer that moved", async (_what, moves) => {
    server.items = [item("c", 1, "ok"), item("d", 2, "ok")];
    let land = () => {}; server.slow = new Promise((done) => { land = done; });
    await show();
    const spot = row("c").querySelector("button")!;
    const mouse = (type: string, movement: number) => act(() => { spot.dispatchEvent(Object.defineProperties(new MouseEvent(type, { bubbles: true }), { movementX: { value: movement }, movementY: { value: 0 } })); });
    mouse("mouseover", 0);
    if (moves) mouse("mousemove", 3);
    const before = document.body.innerHTML;
    land();
    await settle();
    const answers = document.querySelectorAll("[data-needs-quick]").length, all = document.body.textContent!.includes("Approve all");
    if (!moves) { expect([answers > 0, all]).toEqual([true, true]); return; }
    expect([answers, all]).toEqual([0, false]);
    expect(document.body.innerHTML).toBe(before);
  });
  it("a request that is gone opens nothing in its place, also not when it comes back later", async () => {
    server.items = [item("b", 0, "pay")];
    await show("card:t:a");
    expect(openRows()).toEqual([]);
    server.items = [item("a", 0, "pay"), item("b", 0, "pay")];
    await press("Refresh");
    expect(row("a")).toBeTruthy();
    expect(openRows()).toEqual([]);
  });
  it("a request that newer ones pushed to the next page is found there", async () => {
    server.items = [...Array.from({ length: 25 }, (_, n) => item(`n${n}`, 100 - n, "ok")), item("a", 0, "pay")];
    await show("card:t:a");
    await settle();
    expect(openRows()).toEqual(["card:t:a"]);
  });
  it("a card that cannot be read does not pull focus out of the search", async () => {
    server.unread = true;
    await show("card:t:a");
    const search = document.querySelector<HTMLInputElement>('input[type="search"], input')!;
    act(() => search.focus());
    await press("Refresh");
    act(() => search.focus());
    await settle();
    await show("card:t:a");
    expect(document.activeElement).toBe(search);
  });
  it("a request inside a project opens there", async () => {
    server.projects = [{ groupId: "g", name: "Books", sentence: "Books waits for you", count: 1, goals: [], deadWaitCards: [], approvals: [
      { requestId: "req-c", threadId: "t", messageId: "c", summary: "Pays", card: card("c") }, { requestId: "req-b", threadId: "t", messageId: "b", summary: "Pays", card: card("b") }] }];
    await show("card:t:b");
    // The project rows come in their own file, on first use.
    await vi.waitFor(async () => { await settle(); expect(document.querySelector('[data-project-request="b"]')).toBeTruthy(); }, { timeout: 10_000 });
    const request = document.querySelector<HTMLElement>('[data-project-request="b"]')!;
    expect(request.closest("details")!.open).toBe(true);
    expect(document.activeElement).toBe(request);
    expect(request.textContent).toContain("pay --invoice b");
    // Once: a list drawn afresh neither unfolds it again nor takes focus.
    await press(/^Approvals/);
    await press(/^Needs you/);
    expect(document.activeElement?.closest("[data-project-request]") ?? null).toBeNull();
    expect(document.querySelector('[data-project-request="b"]')!.closest("details")!.open).toBe(false);
  });
});

// server/message-tables.ts: a message is its chat AND its id; two chats may hold the same id.
describe("two chats whose requests carry the same message id", () => {
  const inChat = (thread: string, at: number) => ({ ...item("same", at, "ok"), id: `card:${thread}:same`, link: { threadId: thread, messageId: "same" } });
  it("each row shows its own command", async () => {
    server.items = [inChat("t1", 0), inChat("t2", 1)];
    await show("card:t1:same");
    const own = (thread: string) => document.querySelector<HTMLElement>(`li[data-needs-row="card:${thread}:same"]`)!;
    expect(own("t1").textContent).toContain("pay --invoice same in t1");
    expect(own("t1").textContent).not.toContain("in t2");
    await show("card:t2:same");
    expect(own("t2").textContent).toContain("pay --invoice same in t2");
  });
  it("one shown inside a project leaves the other chat's row in the list, and Review opens the right one of two in projects", async () => {
    const approval = (thread: string) => ({ requestId: `req-${thread}`, threadId: thread, messageId: "same", summary: thread, card: card("same") });
    const project = (groupId: string, thread: string) => ({ groupId, name: groupId, sentence: `${groupId} waits for you`, count: 1, goals: [], deadWaitCards: [], approvals: [approval(thread)] });
    server.items = [inChat("t1", 0), inChat("t2", 1), inChat("t3", 2)];
    server.projects = [project("one", "t1"), project("two", "t2")];
    await show("card:t2:same");
    await vi.waitFor(async () => { await settle(); expect(document.querySelectorAll("[data-project-request]")).toHaveLength(2); }, { timeout: 10_000 });
    const [first, second] = [...document.querySelectorAll<HTMLElement>("[data-project-request]")];
    expect([first!.closest("details")!.open, second!.closest("details")!.open]).toEqual([false, true]);
    expect(document.activeElement).toBe(second);
    expect([...document.querySelectorAll<HTMLElement>("li[data-needs-row]")].map((entry) => entry.dataset.needsRow)).toEqual(["card:t3:same"]);
  });
});

describe("a closed row that hides what it would do offers no answer", () => {
  it.each(["pay", "message", "delete", "always-ask", "sensitive", "unattended", "held", "truncated", "needs-look"] as const)("%s: Show details, no Approve and no Deny until it is open", async (bulk) => {
    server.items = [item("a", 0, bulk), item("c", 1, "ok")];
    await show();
    const hide = row("a").querySelector<HTMLButtonElement>('[aria-label="Hide details"]');
    expect(hide).toBeTruthy();
    await act(async () => hide!.click());
    expect(row("a").textContent).not.toContain("Allow once");
    expect(row("a").textContent).not.toContain("Deny");
    expect(row("a").querySelectorAll("[data-needs-quick]")).toHaveLength(0);
    expect(row("a").querySelector('[aria-label="Show details"]')).toBeTruthy();
    expect(row("c").querySelectorAll("[data-needs-quick]")).toHaveLength(2);
    await act(async () => row("a").querySelector<HTMLButtonElement>("[data-needs-open]")!.click());
    await settle();
    expect(row("a").textContent).toContain("pay --invoice a");
    expect([...row("a").querySelectorAll("button")].map((button) => button.textContent)).toEqual(expect.arrayContaining(["Allow once", "Deny"]));
  });
});

it("shows a fresh sign-in failure after dismissal without leaving Needs you", async () => {
  server.items = [];
  const failure: InboxItem = { ...item("first", 0), kind: "error", status: "failed", segment: "connection",
    decision: false, clearable: true, sourceLabel: "Reader · Notes", title: "Sign in needed" };
  server.failedReplies = [failure];
  await show();
  expect(document.body.textContent).toContain("Reader · Notes");
  server.failedReplies = [];
  await press("Dismiss");
  expect(document.body.textContent).not.toContain("Reader · Notes");
  server.failedReplies = [{ ...failure, version: "2", link: { threadId: "t", messageId: "retry" } }];
  await press("Refresh");
  expect(document.body.textContent).toContain("Reader · Notes");
});
