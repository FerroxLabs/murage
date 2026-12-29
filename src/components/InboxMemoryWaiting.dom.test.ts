// @vitest-environment jsdom
// 1.0.26 owner report (12-09): Needs you > Memories, "<project> would like to remember 1 thing", and Review opened nothing the
// owner could reach (a project's proposals sat in Settings > Memory, a card Simple settings hides, inside a closed "Open memory").
// Review now opens the proposals right in the card, each with Keep, Edit and Drop; Drop closes that one proposal.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxMemoryWaiting } from "./InboxMemoryWaiting";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: mocks.api, useStoreIfAny: () => ({ state: { instances: [], bots: [] }, dispatch: vi.fn() }) }));

const ROW = { kind: "room" as const, id: "project-1", name: "Book project", waiting: 1, everyday: 0 };
const ITEM = { id: "proposal-1", version: 1, text: "The book launch is on the first Friday of March", group: "one-by-one", rank: 1, reasons: ["shared-space"], origin: "bot-worked-out", at: 1, later: false, scopeLabel: "Book project" };
const summary = (waiting: number) => ({ subjects: waiting ? [{ ...ROW, waiting, later: 0 }] : [], total: waiting, later: 0 });
const sent = () => mocks.api.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

let root: Root, host: HTMLDivElement, dropped = false;
const card = () => document.querySelector<HTMLElement>(`[data-memory-card="room:project-1"]`)!;
const button = (scope: HTMLElement, label: string) => [...scope.querySelectorAll("button")].find(item => item.textContent === label);
const click = async (element: HTMLElement) => { await act(async () => element.click()); };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  dropped = false;
  mocks.api.mockReset();
  mocks.api.mockImplementation(async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.action === "waiting-list") return { items: dropped ? [] : [ITEM], summary: summary(dropped ? 0 : 1) };
    if (body.action === "review-drop") { dropped = true; return { result: { status: "dropped" }, summary: summary(0) }; }
    return { summary: summary(dropped ? 0 : 1) };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  // as the Inbox mounts it (1.0.25 also passed a page opener; the card no longer leaves the Inbox)
  await act(async () => root.render(createElement(InboxMemoryWaiting, { rows: [ROW], onSettled: () => undefined, onOpenMemory: () => undefined } as never)));
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

describe("a project's memory card in Needs you", () => {
  it("W-REVIEW-INPLACE: Review opens the proposal in the card, with Keep, Edit and Drop", async () => {
    await click(button(card(), "Review")!);
    const row = card().querySelector<HTMLElement>(`[data-memory-item="proposal-1"]`);
    expect(row?.textContent).toContain(ITEM.text);
    expect(["Keep", "Edit", "Drop"].map(label => Boolean(button(row!, label)))).toEqual([true, true, true]);
  });

  it("W-DROP-INPLACE: Drop closes that proposal and it leaves the card", async () => {
    await click(button(card(), "Review")!);
    const drop = button(card().querySelector<HTMLElement>(`[data-memory-item="proposal-1"]`) ?? card(), "Drop");
    expect(drop).toBeDefined();
    await click(drop!);
    expect(sent()).toContainEqual({ action: "review-drop", id: "proposal-1", version: 1 });
    expect(card().querySelector(`[data-memory-item="proposal-1"]`)).toBeNull();
  });
});

it("A9 Inbox batch Undo also reads the item with a lost result", async () => {
  const onSettled = vi.fn();
  await act(async () => root.render(createElement(InboxMemoryWaiting, { rows: [{ ...ROW, everyday: 2, waiting: 2 }], onSettled })));
  mocks.api.mockImplementation(async (_path, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "waiting-list") return { items: ["a", "b"].map(id => ({ ...ITEM, id, group: "everyday" })) };
    if (body.action === "review-keep-all") return { summary: summary(0), results: body.items.map((row: object) => ({ ...row, status: "kept" })) };
    if (body.action === "inspect") return { record: { id: body.id, version: 1, state: "active", text: "Kept item" } };
    if (body.id === "b") throw new TypeError("Failed to fetch");
    return { result: { status: "waiting" }, summary: summary(1) };
  });
  await click(button(card(), "Keep all 2")!); await click(button(card(), "Undo")!);
  expect([onSettled.mock.calls.length, card().textContent!.includes("Waiting for you · 1"), card().textContent!.includes("Current · 1")]).toEqual([2, true, true]);
});

it("R3 Inbox keeps Undo after the last row leaves", async () => {
  const { Inbox } = await import("./Inbox");
  const actions: string[] = [];
  let waiting = true, refreshed = false;
  mocks.api.mockImplementation(async (path, init) => {
    if (path !== "/api/memory/action") {
      if (!waiting && path.startsWith("/api/inbox")) refreshed = true;
      return { items: [], total: 0, unread: 0, decisions: Number(waiting), questions: 0, page: 0, pageSize: 25, memoryWaiting: waiting ? [{ ...ROW, everyday: 1 }] : [] };
    }
    const body = JSON.parse(init.body);
    actions.push(body.action);
    if (body.action === "waiting-list") return { items: [{ ...ITEM, group: "everyday" }] };
    if (body.action === "review-keep-all") {
      waiting = false;
      return { summary: summary(0), results: body.items.map((row: object) => ({ ...row, status: "kept" })) };
    }
    waiting = true;
    return { result: { status: "waiting" }, summary: summary(1) };
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {} })));
  await click(card().querySelector<HTMLButtonElement>("button")!);
  await act(async () => button(host, "Undo")?.click());
  expect([refreshed, actions, host.textContent?.includes(ITEM.text)]).toEqual([true, ["waiting-list", "review-keep-all", "review-undo"], false]);
  expect(host.textContent).toContain("Back in Needs you.");
});

it("R5 Inbox Keep all skips the open correction", async () => {
  const subject = { ...ROW, everyday: 2, waiting: 2 };
  let items = ["a", "b"].map(id => ({ ...ITEM, id, group: "everyday", rank: 2, reasons: [] }));
  const counts = () => ({ subjects: [{ ...subject, waiting: items.length, everyday: items.length, later: 0 }], total: items.length, later: 0 });
  mocks.api.mockImplementation(async (_path, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "review-keep-all") {
      items = items.filter(item => !body.items.some((target: { id: string }) => target.id === item.id));
      return { results: body.items.map((row: object) => ({ ...row, status: "kept" })), summary: counts() };
    }
    return { items, summary: counts() };
  });
  await act(async () => root.render(createElement(InboxMemoryWaiting, { rows: [subject], onSettled: () => undefined })));
  await click(button(card(), "Review")!);
  await click(button(card(), "Edit")!);
  const field = card().querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "My correction");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button(card(), "Keep all 2")!);
  expect([sent().find(body => body.action === "review-keep-all")?.items, card().querySelector("textarea")?.value, host.textContent?.includes("Not saved. Your words are still here.")]).toEqual([[{ id: "b", version: 1 }], "My correction", true]);
});
