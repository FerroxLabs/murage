// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1024-gh46 (extends q1022-cards' file of the same checks)
// Owner of the list: q1022-cards (the Needs you door's list in src/components/Inbox.tsx and the row's Approve hand-off in
// src/components/InboxRequest.tsx InboxQuickAnswer). The respond route and the answer body are q1022-approvefix's;
// this file only checks that every answer goes out through the row's own Approve press, once.
// 1.0.22 MUST-FIX (GitHub #46, #48, #19): approval cards jump under the pointer while you click, so Approve lands on
// the wrong card; there is no "Approve all from <bot>"; an answered card must never be answered again.
//
// The real Inbox (door mode, Needs you) is rendered with its real rows, quick answers and respond hook; only the
// transport is a small in-memory server: the list, the live cards and the respond route, which records every answer
// and takes an answered card off the list. "Under the pointer" is the row's slot: the rows are one fixed-height
// column, so the Nth row is what sits under a pointer parked on the Nth slot.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; bot: string; at: number; bulk: string };
const server = vi.hoisted(() => ({
  rows: [] as Row[],
  answers: [] as Array<{ threadId: string; body: Record<string, unknown> }>,
  /** answered request ids the list still shows, as a stale read does */
  stale: new Set<string>(),
  /** the server's owner-app answer for the page's own Approve all */
  surface: false,
  /** while set, a respond is recorded at once but its reply waits for this (a slow answer) */
  gate: null as Promise<void> | null,
  /** rows whose live card read yields nothing yet (the read lands later) */
  noCard: new Set<string>(),
  /** what the page's own Approve all is answered with */
  preview: null as (() => Promise<unknown>) | null,
  app: "phone",
  apply: null as (() => Promise<unknown>) | null,
}));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<Record<string, unknown>>()), useDesktopSurface: () => true }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const item = (row: Row) => ({
    id: `item-${row.id}`, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false,
    title: "Approval needed", summary: "", sourceLabel: `${row.bot} · Chat`, at: row.at, read: true, snoozedUntil: null, duplicates: 1,
    bulk: row.bulk, toolKind: "command", link: { threadId: `thread-${row.bot}`, messageId: `msg-${row.id}` },
  });
  const card = (row: Row) => ({ title: "Approval needed", subtitle: `ls ${row.id}`, options: ["Allow", "Deny"], requestId: `req-${row.id}`, tool: "Bash", lowRisk: true });
  const api = async (path: string, init?: RequestInit) => {
    await Promise.resolve();
    if (path.startsWith("/api/inbox?")) {
      const items = server.rows.map(item);
      return { items, total: items.length, unread: 0, decisions: items.length, questions: 0, page: 0, pageSize: 25 };
    }
    const messages = path.match(/^\/api\/threads\/([^/]+)\/messages\?around=msg-([^&]+)/);
    if (messages) {
      const row = server.rows.find(entry => entry.id === messages[2]);
      return { messages: row && !server.noCard.has(row.id) ? [{ id: `msg-${row.id}`, card: card(row) }] : [] };
    }
    const respond = path.match(/^\/api\/threads\/([^/]+)\/respond$/);
    if (respond) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      server.answers.push({ threadId: respond[1]!, body });
      if (server.gate) await server.gate;
      const id = String(body.requestId ?? body.requestHandle ?? "").replace(/^req-/, "");
      if (!server.stale.has(id)) server.rows = server.rows.filter(entry => entry.id !== id);
      return { ok: true };
    }
    if (path === "/api/inbox/approve-all/surface") return { show: server.surface, ...(server.preview ? { app: server.app, cautionDismissed: true } : {}) };
    if (path === "/api/inbox/approve-all/preview" && server.preview) return server.preview();
    if (path === "/api/inbox/approve-all/apply" && server.apply) return server.apply();
    return {};
  };
  return { ...real, api, useStoreIfAny: () => undefined };
});
const { Inbox } = await import("../Inbox");

let root: Root;
let refresh = 0;
const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const render = async () => { await act(async () => root.render(createElement(Inbox, { door: true, initialView: "decisions", refreshKey: refresh, onOpen: () => {} } as never))); await settle(); };
// (a periodic read and a mouse-over helper are not used here: these witnesses use touch and focus)

const door = () => document.querySelector<HTMLElement>("[data-needs-door]") ?? document.body;


/** What sits in slot N of the list: the Nth row, live or answered. */
const slots = () => [...door().querySelectorAll<HTMLElement>("li[data-needs-row], li[data-needs-resolved]")];
const approveIn = (slot: HTMLElement | undefined) => [...(slot?.querySelectorAll<HTMLButtonElement>("button[data-needs-quick]") ?? [])].find(button => button.textContent?.includes("Approve"));
const answered = () => server.answers.map(answer => String(answer.body.requestId ?? answer.body.requestHandle));
/** Press the Approve that is under a pointer parked on slot N, and let the answer settle. */
const clickSlot = async (n: number) => {
  const button = approveIn(slots()[n]);
  expect(button, `an Approve button sits in slot ${n}`).toBeTruthy();
  await act(async () => { button!.click(); });
  await settle();
};
const rows = (bot: string, ids: string[], from: number, bulk = "ok") => ids.map((id, at) => ({ id, bot, at: from + at * 1000, bulk }));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.rows = []; server.answers = []; server.stale = new Set(); server.surface = false; server.gate = null; server.noCard = new Set(); server.preview = null; server.app = "phone"; server.apply = null; refresh = 0;
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });


const fire = async (target: Element, type: string) => { await act(async () => { target.dispatchEvent(new Event(type, { bubbles: true })); }); };
const focusIn = async (target: HTMLElement) => { await act(async () => { target.focus(); }); };
/** A key pressed in the list (Tab), then focus lands on a button in it. */
const tabIn = async (target: HTMLElement) => { await fire(target, "keydown"); await focusIn(target); };

describe("q1024-gh46 #46: a finger or the keyboard holds the list as the pointer does", () => {
  it("T1 touch: a finger down on the list (no mouse event yet) keeps slot 1 under it after slot 0 is answered", async () => {
    server.rows = rows("Petra", ["a", "b", "c", "d"], 1_000);
    await render();
    await fire(slots()[0]!, "pointerdown");
    await clickSlot(0);
    await clickSlot(1);
    expect(answered(), "the tap on slot 1 answers b, not the card that slid up").toEqual(["req-a", "req-b"]);
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "the answered card keeps its slot").toBe(true);
  });

  it("T2 keyboard: focus inside the list holds it, so the next Approve is the card that was next", async () => {
    server.rows = rows("Petra", ["a", "b", "c", "d"], 1_000);
    await render();
    await tabIn(approveIn(slots()[0])!);
    await clickSlot(0);
    await clickSlot(1);
    expect(answered(), "slot 1 still answers b").toEqual(["req-a", "req-b"]);
  });

  it("T3 a touch outside the list lets it close up", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    await render();
    await fire(slots()[0]!, "pointerdown");
    await clickSlot(0);
    expect(slots()[0]?.hasAttribute("data-needs-resolved")).toBe(true);
    await fire(document.body, "pointerdown");
    expect(slots().length, "closed up to the two cards still waiting").toBe(2);
    expect(slots().some(slot => slot.hasAttribute("data-needs-resolved"))).toBe(false);
  });

  it("T4 focus moving out of the list lets it close up", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    const outside = document.createElement("button"); document.body.append(outside);
    await render();
    await tabIn(approveIn(slots()[0])!);
    await clickSlot(0);
    expect(slots()[0]?.hasAttribute("data-needs-resolved")).toBe(true);
    await focusIn(outside);
    expect(slots().length).toBe(2);
    expect(slots().some(slot => slot.hasAttribute("data-needs-resolved"))).toBe(false);
  });

  const overDoor = async () => { await act(async () => { door().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })); }); };
  const leaveDoor = async () => { await act(async () => { door().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); }); };

  it("T5 the pointer leaving while focus is still inside keeps the hold", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    await render();
    await overDoor();
    await tabIn(approveIn(slots()[0])!);
    await clickSlot(0);
    await leaveDoor();
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "the answered card keeps its slot while focus is inside").toBe(true);
    expect(slots().length).toBe(3);
  });

  it("T6 focus leaving while the pointer is over the list keeps the hold (key hold first, pointer second)", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    const outside = document.createElement("button"); document.body.append(outside);
    await render();
    // the pointer comes over the list only after the card was answered by key
    await tabIn(approveIn(slots()[0])!);
    await clickSlot(0); await overDoor();
    await focusIn(outside);
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "the answered card keeps its slot under the pointer").toBe(true);
    expect(slots().length).toBe(3);
    await leaveDoor();
    expect(slots().length, "closes up once both are gone").toBe(2);
  });

  it("T7 Tab in from a control outside the list: the key is pressed outside, focus lands inside, and the pointer leaving keeps the hold", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    const outside = document.createElement("button"); document.body.append(outside);
    await render();
    await overDoor();
    await fire(outside, "keydown");
    await focusIn(approveIn(slots()[0])!);
    await clickSlot(0);
    await leaveDoor();
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "focus is inside, so the answered card keeps its slot").toBe(true);
    expect(slots().length).toBe(3);
  });

  it("T8 a button clicked with the mouse has focus; a key pressed on it then makes focus the hold, so the pointer leaving keeps it", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    await render();
    await overDoor();
    await focusIn(approveIn(slots()[0])!);
    await fire(approveIn(slots()[0])!, "keydown");
    // the card is answered elsewhere (another window): a read lands, nothing in the list moves focus
    server.rows = server.rows.filter(row => row.id !== "a"); refresh += 1; await render();
    await leaveDoor();
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "a key was pressed with focus inside, so the card answered elsewhere keeps its slot").toBe(true);
    expect(slots().length).toBe(3);
  });

  // What a browser sends for one tap (probed on a phone page): the mouse "leaves" as soon as the answered row's button is gone.
  const pointer = async (target: Element, type: string, pointerType: string) => { await act(async () => { target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pointerType })); }); };
  const tapSlot = async (n: number) => {
    const target = approveIn(slots()[n])!;
    await pointer(target, "pointerover", "touch"); await pointer(target, "pointerdown", "touch"); await overDoor();
    await clickSlot(n);
    await leaveDoor();
  };

  it("T9 a finger: the row answered by a tap keeps its slot, the next tap answers the next card, a tap outside closes up", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    await render();
    await tapSlot(0);
    expect(slots()[0]?.hasAttribute("data-needs-resolved"), "the answered card keeps its slot").toBe(true);
    await tapSlot(1);
    expect(answered()).toEqual(["req-a", "req-b"]);
    await pointer(document.body, "pointerdown", "touch");
    expect(slots().length).toBe(1);
  });

  it("T10 a mouse used after a finger closes the list up when it leaves", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000);
    await render();
    await tapSlot(0);
    await pointer(slots()[1]!, "pointerover", "mouse"); await overDoor(); await leaveDoor();
    expect(slots().length).toBe(2);
  });
});

describe("the page's Approve all while the list is held", () => {
  const scrolled = vi.fn();
  const over = async () => { await act(async () => { door().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })); }); };
  beforeEach(() => { scrolled.mockReset(); Element.prototype.scrollIntoView = scrolled; });
  afterEach(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });
  const failLate = async (held: boolean) => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000); server.surface = true;
    let fail!: () => void;
    server.preview = () => new Promise((_, reject) => { fail = () => reject(new Error("The approvals could not be read.")); });
    await render();
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-approve-all]")!.click(); }); await settle();
    if (held) await over();
    await act(async () => { fail(); }); await settle();
    return document.querySelector<HTMLElement>('[role="alert"]')!;
  };

  it("H1 a late failure does not scroll the held list: its line stands in the page's head", async () => {
    const line = await failLate(true);
    expect(line.textContent).toContain("The approvals could not be read.");
    expect(scrolled).not.toHaveBeenCalled();
    expect(line.closest(".lk-page-head")).not.toBeNull();
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });

  it("H2 with nobody on the list the line stands above the rows and is brought into view, as before", async () => {
    const line = await failLate(false);
    expect(line.closest(".lk-page-head")).toBeNull();
    expect(scrolled).toHaveBeenCalled();
  });

  it("H3 the result line over the held rows belongs to the list: a finger or a pointer on it closes nothing up", async () => {
    const line = await failLate(true);
    server.rows = server.rows.slice(1); refresh += 1; await render();
    expect(slots().length, "the row that left keeps its slot").toBe(3);
    await act(async () => { line.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true }), { pointerType: "touch" })); });
    expect(slots().length).toBe(3);
    await act(async () => { door().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: line })); });
    expect(slots().length).toBe(3);
    await act(async () => { line.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); });
    expect(slots().length, "left for good").toBe(2);
  });

  it("H4 a batch that is out of date does not scroll the held list: its line stands in the head", async () => {
    server.rows = rows("Petra", ["a", "b", "c"], 1_000); server.surface = true; server.app = "desktop";
    server.preview = async () => ({ batchId: "b", more: 0, excluded: [], eligible: ["a", "b", "c"].map(id => ({ threadId: "thread-Petra", requestId: `req-${id}`, messageId: `msg-${id}`, wants: "ls", kindLine: "command", digest: id, card: { tool: "Bash" } })) });
    let expire!: () => void;
    server.apply = () => new Promise((_, reject) => { expire = () => reject(Object.assign(new Error("out of date"), { status: 409, body: { code: "batch_unknown" } })); });
    await render();
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-approve-all]")!.click(); }); await settle();
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-review-approve]")!.click(); }); await settle();
    await over(); scrolled.mockReset();
    await act(async () => { expire(); }); await settle();
    const said = [...document.querySelectorAll<HTMLElement>('[role="status"]')].filter(one => one.textContent === "This list is out of date. Nothing was approved.");
    expect(scrolled).not.toHaveBeenCalled();
    expect(said).toHaveLength(1);
    expect(said[0]!.closest(".lk-page-head")).not.toBeNull();
  });
});
