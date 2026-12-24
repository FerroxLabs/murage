// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE28, mounted: the real Inbox renders its project rows (Inbox.tsx ProjectRows), the owner presses a row's
// button, and the write meets a newer version (the step or goal is gone, or the server answers 409 "changed"). The Inbox
// reads /api/inbox again by itself, so the fresh row replaces the stale one, and the line says it was reloaded.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStoreIfAny: () => undefined }));
import { Inbox } from "./Inbox";

const emptyPage = { items: [], total: 0, unread: 0, decisions: 0, questions: 0, page: 0, pageSize: 25 };
const stepRow = (sentence: string, cardId: string) => ({ groupId: "g", sentence, approvals: [], goals: [], deadWaitCards: [{ cardId, waitingKind: "restart" }] });
const goalRow = (sentence: string, goalId: string) => ({ groupId: "g", sentence, approvals: [], goals: [{ goalId, state: "awaiting_plan_ok" }], deadWaitCards: [] });
const changed409 = () => Object.assign(new Error("changed"), { status: 409, body: { error: "changed" } });
let root: Root, host: HTMLDivElement;
const settle = async () => { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); api.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it.each([
  ["a step that is gone", stepRow("Old step is waiting", "c1"), stepRow("Fresh step is waiting", "c2"), "Cancel step",
    (path: string) => path === "/api/groups/g/board" ? { cards: [] } : undefined, "This step changed, so it was reloaded. Try again."],
  ["a step the server calls changed", stepRow("Old step is waiting", "c1"), stepRow("Fresh step is waiting", "c2"), "Cancel step",
    (path: string) => { if (path === "/api/groups/g/board") return { cards: [{ id: "c1", revision: 1 }] }; if (path === "/api/groups/g/board/cards/c1") throw changed409(); return undefined; }, "This step changed, so it was reloaded. Try again."],
  ["a goal that was replaced", goalRow("Old plan needs your OK", "goal-1"), goalRow("Fresh plan needs your OK", "goal-2"), "Approve",
    (path: string) => path === "/api/groups/g/project" ? { goal: { id: "goal-2", revision: 1 } } : undefined, "This goal changed, so it was reloaded. Try again."],
  ["a goal the server calls changed", goalRow("Old plan needs your OK", "goal-1"), goalRow("Fresh plan needs your OK", "goal-1b"), "Approve",
    (path: string) => { if (path === "/api/groups/g/project") return { goal: { id: "goal-1", revision: 1 } }; if (path === "/api/groups/g/project/goals/goal-1") throw changed409(); return undefined; }, "This goal changed, so it was reloaded. Try again."],
])("SE28 %s: the Inbox reloads the project rows by itself and says so", async (_name, before, after, label, write, line) => {
  let inboxReads = 0;
  api.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/inbox?")) { inboxReads += 1; return { ...emptyPage, projects: [inboxReads === 1 ? before : after] }; }
    const answer = write(path);
    return answer ?? {};
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  // the project rows are a lazy chunk: wait until it has loaded (a cold import takes longer than a few ticks)
  for (let tick = 0; tick < 200 && !document.body.textContent?.includes(before.sentence); tick += 1) await settle();
  expect(document.body.textContent).toContain(before.sentence);
  const button = [...document.querySelectorAll("button")].find(node => node.textContent === label);
  expect(button, `${label} button`).toBeDefined();
  await act(async () => { button!.click(); });
  await settle();
  expect([document.body.textContent?.includes(after.sentence), document.body.textContent?.includes(before.sentence)]).toEqual([true, false]);
  expect(document.querySelector("[role=status]")?.textContent).toBe(line);
  expect(document.querySelector("[role=status]")?.textContent).not.toMatch(/Refresh/);
});

// The line is a claim about the read, so it waits for it (Astra f52a2d68c4 High): never shown while the read is in flight,
// never after a read that failed (the read error shows instead), and still shown when the fresh read has no project rows.
const reloadedLine = "This step changed, so it was reloaded. Try again.";
async function pressStaleStep(secondRead: () => Promise<unknown>) {
  let inboxReads = 0;
  api.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/inbox?")) { inboxReads += 1; return inboxReads === 1 ? { ...emptyPage, projects: [stepRow("Old step is waiting", "c1")] } : secondRead(); }
    return path === "/api/groups/g/board" ? { cards: [] } : {};
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  for (let tick = 0; tick < 200 && !document.body.textContent?.includes("Old step is waiting"); tick += 1) await settle();
  const button = [...document.querySelectorAll("button")].find(node => node.textContent === "Cancel step");
  expect(button, "Cancel step button").toBeDefined();
  await act(async () => { button!.click(); });
  await settle();
  return () => inboxReads;
}
it("SE28 the reloaded line waits for the re-read to land", async () => {
  let land!: (value: unknown) => void;
  const reads = await pressStaleStep(() => new Promise(resolve => { land = resolve; }));
  expect(reads()).toBe(2);
  expect(document.body.textContent).not.toContain(reloadedLine);
  await act(async () => { land({ ...emptyPage, projects: [stepRow("Fresh step is waiting", "c2")] }); });
  await settle();
  expect(document.querySelector("[role=status]")?.textContent).toBe(reloadedLine);
});
it("SE28 a failed re-read makes no reloaded claim", async () => {
  await pressStaleStep(async () => { throw new Error("Inbox could not load."); });
  expect(document.querySelector("[role=alert]")?.textContent).toContain("Inbox could not load.");
  expect(document.body.textContent).not.toContain(reloadedLine);
});
it("SE28 a re-read with no project rows left still says it was reloaded", async () => {
  await pressStaleStep(async () => ({ ...emptyPage, projects: [] }));
  expect(document.body.textContent).not.toContain("Old step is waiting");
  expect(document.querySelector("[role=status]")?.textContent).toBe(reloadedLine);
});

// q1026-auditui (MAIN r280 item 4): a restart can stop two cards. Each row, and its Skip question, says which card it is about.
it("two stopped cards are told apart by number and title, in the row and in the Skip question; a forgotten title shows the number alone", async () => {
  const cards = [{ cardId: "c1", waitingKind: "restart", number: 3, title: "Book the hall" }, { cardId: "c2", waitingKind: "restart", number: 4, title: "Print the posters" }, { cardId: "c3", waitingKind: "restart", number: 5, title: "" }];
  const patched: string[] = [];
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.startsWith("/api/inbox?")) return { ...emptyPage, projects: [{ groupId: "g", sentence: "Fair: 3 things need your OK", approvals: [], goals: [], deadWaitCards: cards }] };
    if (path === "/api/groups/g/board") return { cards: cards.map(card => ({ id: card.cardId, revision: 1 })) };
    if (path.startsWith("/api/groups/g/board/cards/")) patched.push(`${path.split("/").at(-1)} ${JSON.parse(init!.body!).action}`);
    return {};
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  for (let tick = 0; tick < 200 && !document.body.textContent?.includes("Fair: 3 things"); tick += 1) await settle();
  const rows = () => [...document.querySelectorAll("li")].filter(node => node.textContent?.includes("This step stopped at a restart"));
  expect(rows().map(node => node.querySelector("p")?.textContent)).toEqual(["Card 3: Book the hall", "Card 4: Print the posters", "Card 5"]);
  const press = async (row: Element, label: string) => { const button = [...row.querySelectorAll("button")].find(node => node.textContent === label); expect(button, `${label} button`).toBeDefined(); await act(async () => { button!.click(); }); await settle(); };
  await press(rows()[1]!, "Skip");
  expect(document.querySelector('[aria-label="Confirm skip"]')?.textContent).toContain("Card 4: Print the posters");
  await press(rows()[1]!, "Done without review");
  await press(rows()[0]!, "Cancel step");
  expect(patched).toEqual(["c2 done", "c1 cancel"]);
});
