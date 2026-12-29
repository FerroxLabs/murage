// @vitest-environment jsdom
// q1026-carried-b H58 (ledger LEDGER-1026 H58, carried-17 WRITER-CARD): a bot's request to change its own settings is the same
// writer card on every surface. The Inbox list and the Needs you door (NeedsYouPageBody renders <Inbox door>) read the waiting
// card from the transcript; an own-write card there showed only "Question needs an answer" with no fields and no answer, so
// the owner had to open the chat to see what would change. Each surface now shows the card's typed fields and answers it
// through the same POST /api/threads/:id/respond body the chat card sends ({ requestId, behavior, stateRevision }).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inbox } from "./Inbox";
import { todayQuickAnswer } from "./today/today-quick";

const mocks = vi.hoisted(() => ({ calls: [] as { url: string; init?: { method?: string; body?: string } }[], answered: false, project: false }));
const ownWrite = () => ({
  id: "own-writer-card-hold-1", at: 1_000, role: "bot", kind: "options",
  card: {
    kind: "own-write", requestId: "own-hold-1", title: "Review this change", subtitle: "W-ABC123", options: ["Allow", "Don't allow"],
    writer: { version: 1, holdId: "hold-1", stateRevision: 3, state: "waiting", tool: "update_bot", bodyHash: "h", ref: "W-ABC123",
      detail: JSON.stringify({ name: "Fixture helper", instructions: "Answer in short lines" }) },
  },
});
const item = () => ({
  id: "inbox-own-1", version: "v1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false,
  title: "Question needs an answer", summary: "", sourceLabel: "Fixture bot · Chat", botId: "bot-1", at: 1_000, read: false,
  snoozedUntil: null, duplicates: 1, link: { threadId: "thread-1", messageId: "own-writer-card-hold-1" },
});
vi.mock("@/state/store", () => ({
  useStoreIfAny: () => undefined,
  api: vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    mocks.calls.push({ url, ...(init?.method ? { init } : {}) });
    if (url.startsWith("/api/inbox?")) {
      // The project desk groups its open cards above the list (server readProjectDecisions); the list then leaves them out.
      if (mocks.project) return { items: [], total: 0, unread: 0, decisions: 0, approvals: 0, questions: 0, connections: 0, page: 0, pageSize: 25,
        projects: mocks.answered ? [] : [{ groupId: "group-1", name: "Fixture project", sentence: "Fixture project needs 1 answer", count: 1, goals: [], deadWaitCards: [],
          approvals: [{ requestId: "own-hold-1", threadId: "thread-1", messageId: "own-writer-card-hold-1", summary: "Review this change", card: ownWrite().card }] }] };
      const items = mocks.answered ? [] : [item()];
      return { items, total: items.length, unread: items.length, decisions: items.length, approvals: items.length, questions: 0, connections: 0, page: 0, pageSize: 25 };
    }
    if (url.startsWith("/api/threads/thread-1/messages")) return { messages: [ownWrite()] };
    if (url === "/api/threads/thread-1/respond") { mocks.answered = true; return { writer: { ...ownWrite().card.writer, state: "declined" } }; }
    return {};
  }),
}));

let root: Root, host: HTMLDivElement;
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const mount = async (door: boolean) => {
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {}, door } as never)));
  await settle();
};
const card = () => document.querySelector<HTMLElement>("[data-testid='own-write-card']");
const responds = () => mocks.calls.filter(call => call.url === "/api/threads/thread-1/respond");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.calls = []; mocks.answered = false; mocks.project = false;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe.each([["Inbox list", false], ["Needs you door", true]] as const)("H58 writer card on the %s", (_surface, door) => {
  it("shows the change in typed fields, headed by what it is, and answers it on the card's own route", async () => {
    await mount(door);
    if (door && !card()) {
      // The door opens a row in place: its expand shows the card body.
      const toggle = host.querySelector<HTMLButtonElement>(`button[data-needs-open="${item().id}"]`);
      expect(toggle?.getAttribute("aria-expanded")).toBe("false");
      await act(async () => toggle!.click());
      await settle();
    }
    // The row's own headline (the door's row line, the list card's first heading), not the writer card's heading inside it.
    const headline = door ? document.getElementById("needs-row-line-inbox-own-1") : document.querySelector("[data-inbox-id] h3");
    expect(headline?.textContent, "headline is the writer card's title, not a generic question").toBe("Review this change");
    // The writer card rides its own lazy chunk (LazyChatCards): give the first import time to land.
    for (let i = 0; i < 100 && !card(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(card(), "the writer card renders on this surface").not.toBeNull();
    const fields = card()!.querySelector("[data-testid='own-write-fields']")!.textContent ?? "";
    expect(fields).toContain("Fixture helper");
    expect(fields).toContain("Answer in short lines");
    const deny = [...card()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Don’t allow");
    expect(deny, "the card can be answered here").toBeDefined();
    // Its options-and-no-tool shape read as a question: a second, generic answer panel posted without the state revision.
    expect(document.querySelector("[data-question-state]"), "no generic question panel answers it here").toBeNull();
    await act(async () => deny!.click());
    await settle();
    expect(responds().map(call => JSON.parse(call.init!.body!))).toEqual([{ requestId: "own-hold-1", behavior: "deny", stateRevision: 3 }]);
    expect(card(), "an answered card leaves the surface").toBeNull();
  });
});

// Astra precheck (q1026-carried-b r2, BLOCK High 1 and 2): the sibling surfaces that reach the same card.
const fieldsOf = () => card()!.querySelector("[data-testid='own-write-fields']")!.textContent ?? "";
const denyOf = () => [...card()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Don’t allow");
const waitCard = async () => { for (let i = 0; i < 100 && !card(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };

describe("H58 writer card on the project desk rows of the Inbox", () => {
  it("shows the change and answers it on the card's own route, then the row leaves", async () => {
    mocks.project = true;
    await mount(false);
    await waitCard();
    expect(card()?.closest("details") ?? null, "the writer card renders inside the project's row").not.toBeNull();
    expect(fieldsOf()).toContain("Fixture helper");
    expect(document.querySelector("[data-question-state]"), "no generic question panel answers it here").toBeNull();
    await act(async () => denyOf()!.click());
    await settle();
    expect(responds().map(call => JSON.parse(call.init!.body!))).toEqual([{ requestId: "own-hold-1", behavior: "deny", stateRevision: 3 }]);
    expect(card(), "an answered card leaves the project rows").toBeNull();
  });
});

describe("H58 writer card on a Today Decide row", () => {
  it("shows the change instead of a one-click answer, says what it is, and settles the row once answered", async () => {
    const settled = vi.fn(), said = vi.fn();
    const slot = todayQuickAnswer({ request: { threadId: "thread-1", messageId: "own-writer-card-hold-1", version: "v1", botName: "Fixture bot" } } as never,
      { labelledBy: "today-line", settled, said });
    await act(async () => root.render(slot));
    await settle();
    await waitCard();
    expect(said).toHaveBeenCalledWith("Review this change");
    expect(card(), "the writer card renders on the Today row").not.toBeNull();
    expect(fieldsOf()).toContain("Answer in short lines");
    await act(async () => denyOf()!.click());
    await settle();
    expect(responds().map(call => JSON.parse(call.init!.body!))).toEqual([{ requestId: "own-hold-1", behavior: "deny", stateRevision: 3 }]);
    expect(settled, "the Today row is settled once the answer is accepted").toHaveBeenCalledTimes(1);
  });
});
