// @vitest-environment jsdom
// 1.0.26 owner report (12-09): Needs you > Memories, "<project> would like to remember 1 thing", and Review opened nothing the
// owner could reach (a project's proposals sat in Settings > Memory, a card Simple settings hides, inside a closed "Open memory").
// Review now opens the proposals right in the card, each with Keep, Edit and Drop; Drop closes that one proposal.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxMemoryWaiting } from "./InboxMemoryWaiting";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: mocks.api }));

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
