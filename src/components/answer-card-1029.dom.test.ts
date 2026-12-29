// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The card that comes up by itself (designs projects-cards-1, SPEC section 2), over the real store and a stand-in server.
// THE RULE (owner: "The answers to that card go into the message queue ... now I'm jammed"): an answer on a card leaves only
// through the card's own answer route. Never the message box, a send route, or the list of waiting messages.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";
import { cardAnswerLines, rememberCardAnswer, sentCardAnswer } from "../lib/card-answer-line";
import { emitInboxChanged } from "../lib/inbox-changed";
import { StoreProvider, useStore, type Action, type Bot, type Message } from "../state/store";
import { useLostAnswers } from "../lib/lost-answer";
import AnswerCard, { waitingAsks } from "./AnswerCard";
import { QuestionCard } from "./QuestionCard";
import { needsLines } from "../lib/today-needs";
import { useBoardHold } from "./today/board-hold";
import { TodayBoard } from "./today/TodayBoard";
import { NeedsBlock } from "./today/NeedsBlock";
import type { NeedsSummaryRow } from "./shell/shell-contract";

type Card = Record<string, unknown>;
const WAITS = "The message that waits.";
const DAYS = ["Friday 9 January", "Monday 12 January", "Wednesday 14 January"];
const question = (id: string, more: Card = {}): Card => ({
  title: "Question", subtitle: "", options: [], requestHandle: `q.${id}`, answerAsSend: true,
  questions: [{ handle: "q.0", questionHandle: "q.0", question: "Which delivery day should I book?\nThe supplier offers three.", multiSelect: false, allowOther: true,
    options: DAYS.map((label, i) => ({ label, handle: `o.0.${i}` })) }],
  ...more,
});
const request = (id: string, more: Card = {}): Card => ({ title: "Approval needed", subtitle: "Shortlist.xlsx", options: ["Allow", "Deny"], requestHandle: `p.${id}`, tool: "Edit", lowRisk: true, ...more });

let cards: Map<string, Card | null>;
let calls: Array<{ method: string; path: string; body?: Record<string, unknown> }>;
let respond: (card: string, body: Record<string, unknown>) => Response | Promise<Response>;
let inbox: Array<Record<string, unknown>>;
let state: ReturnType<typeof useStore>["state"];
let dispatch: (action: Action) => void;
let rows: NeedsSummaryRow[];
let desktop: boolean;
let offline: boolean;
let lost: Array<Record<string, unknown>>;
let extra: React.ReactNode;
let view: ReturnType<typeof mount>;
let restore: () => void;
class Stream {
  static latest: Stream;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
}
const bots = () => [
  { id: "wren", name: "Wren", threadId: "t-wren", color: "violet", modelSelection: { instanceId: "engine" }, messages: [], tasks: [] },
  { id: "moss", name: "Moss", threadId: "t-moss", color: "pink", modelSelection: { instanceId: "engine" }, messages: [], tasks: [] },
  { id: "quill", name: "Quill", threadId: "t-quill", color: "blue", modelSelection: { instanceId: "engine" }, messages: [], tasks: [] },
] as unknown as Bot[];
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const row = (bot: string, id: string, version = "v1"): NeedsSummaryRow => ({ id, botId: bot, line: "", meta: "", open() {}, segment: "question", source: `${bot[0]!.toUpperCase()}${bot.slice(1)} · Supplier list`, request: { threadId: `t-${bot}`, messageId: id, version } });

function Board() {
  const needs = needsLines({ now: Date.now(), count: rows.length, rows, restore: [], reconnectApps: [], handoffs: [], routines: [], runs: [], bots: [], botNames: {} });
  const block = h(NeedsBlock, { needs, count: rows.length, expanded: false, onExpand() {}, onCollapse() {}, onOpenLine() {}, onOpenDoor() {} });
  return h(TodayBoard, { hold: useBoardHold(), view: "calm", cards: needs.nothing ? [] : [{ id: "needs", node: block }] });
}

function Probe() {
  ({ state, dispatch } = useStore());
  return h("div", null, h("textarea", { "aria-label": "box", defaultValue: "Take the second one" }), h(AnswerCard, { rows, desktop, lostAnswers: useLostAnswers(desktop && state.connected) }),
    desktop && state.activeView === "today" && h(Board), extra);
}
const draw = () => { view.rerender(h(StoreProvider, null, h(Probe))); };
async function start() {
  view = mount(h(StoreProvider, null, h(Probe)));
  await flush();
  await act(async () => { Stream.latest.onopen?.(); Stream.latest.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" }); });
  await flush(50);
  await act(async () => { dispatch({ type: "select", id: "wren" }); });
  await flush(20);
}
const box = () => document.querySelector<HTMLElement>("[data-answer-card]");
const kind = () => box()?.dataset.answerCard;
const button = (name: string) => [...(box()?.querySelectorAll("button") ?? [])].find((one) => (one.getAttribute("aria-label") ?? one.textContent ?? "").replace(/\d$/, "").trim() === name);
const click = async (name: string) => { const one = button(name); if (!one) throw new Error(`no button ${name}: ${box()?.textContent}`); await act(async () => { one.click(); }); await flush(); };
const type = async (text: string) => {
  const input = box()!.querySelector("input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const posts = () => calls.filter((call) => call.method !== "GET" && /\/(respond|messages|send|queue)/.test(call.path));
const settle = (id: string, card: Card) => cards.set(id, { ...cards.get(id)!, ...card });

beforeAll(() => {
  restore = installDOMHarness();
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
  (globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };
});
afterAll(() => restore());
beforeEach(() => {
  localStorage.clear();
  cards = new Map([["ask-one", question("ask-one")]]);
  rows = [row("moss", "ask-one")];
  inbox = [];
  lost = [];
  calls = [];
  extra = null;
  desktop = true;
  offline = false;
  respond = (card) => { settle(card, { answered: "answer" }); return Response.json({ ok: true, outcome: "answered", threadId: "t-moss", text: "x" }); };
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-05T12:00:00Z"));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method: init?.method ?? "GET", path, ...(body ? { body } : {}) });
    if (path.endsWith("/api/config")) return Response.json({ surface: desktop ? "desktop" : "remote", composio: {} });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: bots(), groups: [], pendingSends: { "t-moss": [{ queueId: "queue-1", text: WAITS, state: "queued", sendId: "send-1", at: 1 }] } });
    if (path.startsWith("/api/inbox")) return Response.json({ items: inbox, decisions: inbox.length, ...(lost.length ? { lostAnswers: lost } : {}) });
    const around = /\/api\/threads\/[^/]+\/messages\?around=([^&]+)/.exec(path)?.[1];
    if (around && offline) return Response.json({ error: "no" }, { status: 503 });
    if (around) { const card = cards.get(around); return Response.json({ answerState: card?.answerState, messages: card ? [{ id: around, role: "bot", kind: "options", at: 1, card }] : [] }); }
    if (path.endsWith("/respond")) return respond(String(body!.requestHandle).slice(2), body!);
    return Response.json({});
  });
});
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the rule: an answer on a card is never a chat message", () => {
  it("a pick, with a message waiting in that chat: one answer on the card's own route; the waiting list, the message box and its focus stay", async () => {
    respond = (card) => { settle(card, { answered: "answer" }); return Response.json({ ok: true, outcome: "answered", threadId: "t-moss", queued: true, queueId: "queue-2", text: DAYS[0] }); };
    await start();
    const before = state.pendingQueued["t-moss"];
    expect(before?.map((entry) => entry.text)).toEqual([WAITS]);
    document.querySelector("textarea")!.focus();
    await flush(500);
    expect(box()?.textContent).toContain("Which delivery day should I book?");
    await click(DAYS[0]!);
    expect(posts()).toEqual([{ method: "POST", path: "/api/threads/t-moss/respond", body: { requestHandle: "q.ask-one", action: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] } }]);
    expect(state.pendingQueued["t-moss"]).toEqual(before);
    expect(document.querySelector("textarea")!.value).toBe("Take the second one");
    expect(document.activeElement).toBe(document.querySelector("textarea"));
    expect(box()?.textContent).toContain("Answered: Friday 9 January.");
  });

  it("the card in the chat: an answer that waits for a busy bot adds nothing to the waiting messages", async () => {
    respond = (card) => { settle(card, { answered: "answer" }); return Response.json({ ok: true, outcome: "answered", threadId: "t-moss", queued: true, queueId: "queue-2", text: DAYS[1] }); };
    rows = [];
    const card = question("ask-one", { requestId: "q.ask-one" });
    extra = h("div", { id: "chat" }, h(QuestionCard, { message: { id: "ask-one", role: "bot", kind: "options", at: 1, card } as unknown as Message, threadId: "t-moss", botId: "moss", botName: "Moss" }));
    await start();
    await act(async () => { [...document.querySelectorAll<HTMLElement>("#chat [role=radio]")][1]!.click(); });
    await flush(20);
    expect(posts().map((call) => call.path)).toEqual(["/api/threads/t-moss/respond"]);
    expect(state.pendingQueued["t-moss"]?.map((entry) => entry.text)).toEqual([WAITS]);
  });

  it("a pick after the question disappeared says it ended and leaves the waiting list alone", async () => {
    respond = (id) => { cards.delete(id); return Response.json({ error: "request_unavailable" }, { status: 409 }); };
    await start();
    await flush(500);
    await click(DAYS[0]!);
    expect(box()?.textContent ?? "").toContain("This question is no longer waiting");
    expect(posts().map((call) => call.path)).toEqual(["/api/threads/t-moss/respond"]);
    expect(state.pendingQueued["t-moss"]?.map((entry) => entry.text)).toEqual([WAITS]);
  });

  it.each([{ outcome: "unavailable" }, { cancelled: true }])("a closed request never says the answer was accepted (%j)", async (result) => {
    respond = () => Response.json({ ok: true, ...result });
    await start();
    await flush(500);
    await click(DAYS[0]!);
    expect(kind()).toBe("elsewhere");
    expect(box()?.textContent).toContain("This question is no longer waiting");
    expect(posts().map((call) => call.path)).toEqual(["/api/threads/t-moss/respond"]);
  });

  it("the question is gone when the typed answer arrives: dropped, said so, the words stay on the card with Copy and go nowhere", async () => {
    respond = (card) => { settle(card, { expired: true }); return Response.json({ error: "This question expired before it was answered. Send your answer as a message instead.", code: "question_expired" }, { status: 409 }); };
    await start();
    const before = state.pendingQueued["t-moss"];
    await flush(500);
    await type("Book Tuesday if they have it");
    await click("Answer");
    await flush(20);
    expect(kind()).toBe("late");
    expect(box()?.textContent).toContain("This question ended before you finished");
    expect(box()?.textContent).toContain("Book Tuesday if they have it");
    expect(box()?.textContent).toContain("What you typed here was not sent, and it is not in the chat.");
    expect(posts()).toHaveLength(1);
    expect(state.pendingQueued["t-moss"]).toEqual(before);
    await flush(60_000);
    expect(kind()).toBe("late"); // stays until it is closed
    await click("Close");
    expect(box()).toBeNull();
  });

  it("the chat draws the answer's line on its card, and keeps the bubble of a line whose card is not there or was sent as a message", () => {
    const line = { id: "line", role: "user", kind: "text", at: 2, text: "Book Tuesday", sendId: "ask-ask-one", queueId: "answer-ask-one-1" } as unknown as Message;
    const card = (more: Card) => ({ id: "ask-one", role: "bot", kind: "options", at: 1, card: question("ask-one", more) }) as unknown as Message;
    const drawn = cardAnswerLines([card({ answered: "answer" }), line]);
    expect([...drawn.onCard]).toEqual(["line"]);
    expect(drawn.words.get("ask-one")).toBe("Book Tuesday");
    for (const messages of [[line], [card({ answered: "answer", sentAsMessage: true }), line], [card({ expired: true }), line], [card({}), line]]) expect(cardAnswerLines(messages).onCard.size).toBe(0);
  });

  it("an answered card shows the answer that won, typed words too, not what this copy still had in its field", async () => {
    rows = [];
    const at = (card: Card, answerText?: string) => h("div", { id: "chat" }, h(QuestionCard, { message: { id: "ask-one", role: "bot", kind: "options", at: 1, card: { requestId: "q.ask-one", ...card } } as unknown as Message, threadId: "t-moss", botId: "moss", botName: "Moss", answerText }));
    extra = at(question("ask-one"));
    await start();
    extra = at(question("ask-one", { answered: "answer" }), "Book Tuesday");
    draw();
    await flush();
    expect([...document.querySelectorAll<HTMLInputElement>("#chat input")].map((input) => input.value)).toEqual(["Book Tuesday"]);
    extra = at(question("ask-one", { answered: "answer", answers: [{ id: "q.0", selected: ["o.0.2"] }] }), DAYS[2]);
    draw();
    await flush();
    expect([...document.querySelectorAll("#chat [aria-checked=true]")].map((one) => one.textContent)).toEqual([DAYS[2]]);
  });
});

describe("the card and its states", () => {
  it("a request: Allow once and Don't allow, no Cancel turn, on the card's own route", async () => {
    cards = new Map([["ok-one", request("ok-one")]]);
    rows = [row("moss", "ok-one")];
    respond = (card) => { settle(card, { answered: "allow" }); return Response.json({ ok: true }); };
    await start();
    await flush(500);
    const names = [...box()!.querySelectorAll("button")].map((one) => one.textContent);
    expect(names).toContain("Allow once");
    expect(names).toContain("Don't allow");
    expect(box()!.textContent).not.toMatch(/Cancel turn/i);
    await click("Allow once");
    expect(posts()).toEqual([{ method: "POST", path: "/api/threads/t-moss/respond", body: { requestHandle: "p.ok-one", action: "allow" } }]);
    expect(box()?.querySelector("[role=status]")?.textContent).toBe("Answered.");
    await flush(2_000);
    expect(box()).toBeNull();
  });

  it("shows the accepted Allow once when Don't allow was pressed before its reply", async () => {
    cards = new Map([["ok-one", request("ok-one")]]);
    rows = [row("moss", "ok-one")];
    const allow = Promise.withResolvers<Response>(), deny = Promise.withResolvers<Response>();
    respond = (_, body) => body.action === "allow" ? allow.promise : deny.promise;
    await start();
    await flush(500);
    await click("Allow once");
    await click("Don't allow");
    expect(posts().map(call => call.body?.action)).toEqual(["allow", "deny"]);
    settle("ok-one", { answered: "allow" });
    await act(async () => { allow.resolve(Response.json({ ok: true, outcome: "allowed-once" })); });
    expect(box()?.textContent).toContain("Answered: Approved.Your answer was sent.");
    await act(async () => { deny.resolve(Response.json({ error: "Already answered" }, { status: 409 })); });
    expect(box()?.textContent).not.toContain("Don't allow");
  });

  it("several: oldest first, one at a time, and the next comes after an answer", async () => {
    cards.set("ask-two", question("ask-two"));
    rows = [row("moss", "ask-one"), row("quill", "ask-two")];
    await start();
    await flush(500);
    expect(box()?.textContent).toContain("1 of 2");
    expect(box()?.textContent).toContain("Next: Quill");
    expect(document.querySelectorAll("[data-answer-card]")).toHaveLength(1);
    await click("Next question");
    expect(box()?.querySelector("[role=dialog]")?.textContent).toContain("Quill");
    await flush(400);
    await click("Previous question");
    await flush(400);
    await click(DAYS[0]!);
    expect(kind()).toBe("done");
    await flush(2_100);
    expect(kind()).toBe("ask");
    expect(box()?.querySelector("[role=dialog]")?.textContent).toContain("Quill");
  });

  it("answered elsewhere: the card says which answer won and closes by itself after 4 seconds", async () => {
    await start();
    await flush(500);
    settle("ask-one", { answered: "answer", answerState: "read", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.1"] }] });
    rows = [];
    draw();
    await flush(20);
    expect(kind()).toBe("elsewhere");
    expect(box()?.textContent).toContain("Monday 12 January. Moss has carried on.");
    await flush(4_100);
    expect(box()).toBeNull();
    expect(posts()).toEqual([]);
  });

  it("answered elsewhere while typing: the words stay until the card is closed", async () => {
    await start();
    await flush(500);
    await type("Book Tuesday if they have it");
    settle("ask-one", { answered: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] });
    rows = [];
    draw();
    await flush(20);
    expect(kind()).toBe("late");
    expect(box()?.textContent).toContain("This was answered before you finished");
    expect(box()?.textContent).toContain("The answer was: Friday 9 January.");
    expect(box()?.textContent).toContain("Book Tuesday if they have it");
    expect(posts()).toEqual([]);
  });

  it.each(["answered elsewhere", "expired"])("Today keeps an unfinished Routines answer and offers Copy when %s", async end => {
    const copyText = vi.fn(async () => true);
    vi.stubGlobal("muragebox", { copyText });
    await start();
    await act(async () => { dispatch({ type: "showRoutines" }); });
    await flush(500);
    const input = box()!.querySelector("input")!;
    const words = "Book Tuesday if they have it, otherwise wait for the next delivery window.";
    await type(words);
    await act(async () => { dispatch({ type: "showToday" }); });
    expect(document.querySelector('[data-today-line="ask-one"]')).not.toBeNull();
    expect.soft(box()?.querySelector("input") === input && input.getClientRects().length > 0).toBe(true);
    expect.soft(input.value).toBe(words);
    settle("ask-one", end === "expired" ? { expired: true } : { answered: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] });
    rows = [];
    draw();
    await flush(500);
    expect(kind()).toBe("late");
    expect(box()?.textContent).toContain(end === "expired" ? "This question ended before you finished" : "The answer was: Friday 9 January.");
    expect(box()?.textContent).toContain(words);
    await flush(400);
    await click("Copy");
    expect(copyText).toHaveBeenCalledWith(words);
    expect(posts()).toEqual([]);
  });

  it("Today keeps an unfinished multiple choice answer visible", async () => {
    cards.set("ask-one", question("ask-one", { questions: [{ handle: "q.0", questionHandle: "q.0", question: "Which days work?", multiSelect: true,
      options: DAYS.map((label, i) => ({ label, handle: `o.0.${i}` })) }] }));
    await start();
    await flush(500);
    await click(DAYS[0]!);
    await act(async () => { dispatch({ type: "showToday" }); });
    expect(button(DAYS[0]!)?.getAttribute("aria-pressed")).toBe("true");
    expect(button(DAYS[0]!)?.getClientRects()).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  it("Today only hides the mounted question while its row is drawn after a pointer hold", async () => {
    rows = [];
    await start();
    await act(async () => { dispatch({ type: "showToday" }); });
    const board = document.querySelector("[data-today-view]")!;
    act(() => { board.dispatchEvent(Object.assign(new MouseEvent("pointermove", { bubbles: true }), { pointerType: "mouse" })); });
    rows = [row("moss", "ask-one")];
    draw();
    await flush(500);
    expect(board.querySelector("[data-today-line]")).toBeNull();
    const input = box()?.querySelector("input");
    expect(input?.getClientRects().length).toBe(1);
    await flush(30_000);
    expect(board.querySelector('[data-today-line="ask-one"]')).not.toBeNull();
    expect(input!.isConnected).toBe(true);
    expect(input!.getClientRects()).toHaveLength(0);
    await act(async () => { dispatch({ type: "showRoutines" }); });
    expect(box()?.querySelector("input") === input).toBe(true);
    expect(input!.getClientRects()).toHaveLength(1);
    await click(DAYS[0]!);
    expect(posts()).toEqual([]);
    await flush(400);
    await click(DAYS[0]!);
    expect(posts()).toHaveLength(1);
  });

  it("a question hidden on Today still reports an answer from another device", async () => {
    await start();
    await flush(500);
    await act(async () => { dispatch({ type: "showToday" }); });
    settle("ask-one", { answered: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.1"] }] });
    rows = [];
    draw();
    await flush(500);
    expect(kind()).toBe("elsewhere");
    expect(box()?.textContent).toContain("Monday 12 January");
    expect(posts()).toEqual([]);
  });

  it("put aside with the cross: it stays away for that question, also after a reload, and comes for the next one", async () => {
    await start();
    await flush(500);
    await click("Answer later");
    expect(box()).toBeNull();
    view.unmount();
    await start();
    await flush(500);
    expect(box()).toBeNull();
    cards.set("ask-two", question("ask-two"));
    rows = [row("moss", "ask-one"), row("moss", "ask-two")];
    draw();
    await flush(500);
    expect(box()).not.toBeNull();
    expect(posts()).toEqual([]);
  });

  it("the open chat's own card in view: no second one; scrolled away or in another chat: the card is there", async () => {
    let top = 100;
    extra = h("div", { "data-mid": "ask-one" }, "the chat's own card");
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return { top, bottom: top + 200, height: this.getAttribute("data-mid") ? 200 : 0 } as DOMRect; });
    await start();
    await flush(900);
    expect(box()).not.toBeNull(); // Wren's chat is open
    await act(async () => { dispatch({ type: "select", id: "moss" }); });
    await flush(2_000);
    expect(box()).toBeNull();
    top = -900;
    await flush(1_000);
    expect(box()).not.toBeNull();
  });

  it("no card on the Needs you page, and none for a document, an email or a cut request", async () => {
    await start();
    await flush(500);
    await act(async () => { dispatch({ type: "showNeedsYou" }); });
    await flush(20);
    expect(box()).toBeNull();
    cards = new Map<string, Card>([["a", request("a", { emailSend: {} })], ["b", request("b", { toolInputTruncated: true })], ["c", request("c", { routineRequest: {} })], ["d", request("d", { kind: "publish", publish: {} })]]);
    rows = ["a", "b", "c", "d"].map((id) => row("moss", id));
    await act(async () => { dispatch({ type: "select", id: "wren" }); });
    draw();
    await flush(500);
    expect(box()).toBeNull();
  });

  it("Today keeps the approval buttons when a question is waiting too", async () => {
    cards.set("ok-one", request("ok-one"));
    rows.push({ ...row("quill", "ok-one"), segment: "approval" });
    await start();
    await flush(500);
    await act(async () => { dispatch({ type: "showToday" }); });
    await flush(500);
    expect(button("Allow once")).toBeDefined();
    expect(button("Next question")).toBeUndefined();
    await click("Don't allow");
    expect(posts()).toEqual([{ method: "POST", path: "/api/threads/t-quill/respond", body: { requestHandle: "p.ok-one", action: "deny" } }]);
    await act(async () => { dispatch({ type: "select", id: "wren" }); });
    await flush(2500);
    expect(box()?.textContent).toContain("Which delivery day should I book?");
  });

  it("a phone: the card reads what waits by itself", async () => {
    desktop = false;
    rows = [];
    inbox = [{ id: "x", version: "v1", kind: "request", status: "pending", segment: "question", decision: true, title: "", summary: "", sourceLabel: "Moss · Supplier list", botId: "moss", at: 1, link: { threadId: "t-moss", messageId: "ask-one" } }];
    await start();
    await flush(500);
    expect(box()?.textContent).toContain("Which delivery day should I book?");
    expect(box()?.textContent).toContain("· Supplier list");
    await act(async () => { dispatch({ type: "showToday" }); });
    await flush(500);
    expect(box()?.textContent).toContain("Which delivery day should I book?");
  });
});

describe("Murage does not answer", () => {
  const down = () => { offline = true; respond = () => Response.json({ error: "Murage is starting" }, { status: 503 }); };
  it.each(["a pick", "typed words"])("%s: the card stays with its error, and the answer can be given again; it never says the question ended", async (how) => {
    await start();
    await flush(500);
    down();
    const give = async () => { if (how === "a pick") await click(DAYS[0]!); else { await type("Friday, before noon"); await click("Answer"); } await flush(3_000); };
    await give();
    expect([kind(), box()?.querySelector("[role=alert]")?.textContent]).toEqual(["ask", expect.stringContaining("Murage is starting")]);
    offline = false;
    respond = (card) => { settle(card, { answered: "answer" }); return Response.json({ ok: true, outcome: "answered", threadId: "t-moss", text: "x" }); };
    if (how === "a pick") await click(DAYS[0]!); else await click("Answer");
    expect(kind()).toBe("done");
  });

  it("the question leaves the list while Murage does not answer: nothing is said about it, and once it is listed again it can be answered", async () => {
    await start();
    await flush(500);
    offline = true;
    rows = []; draw();
    await flush(500);
    expect(["ask", undefined]).toContain(kind());
    offline = false;
    rows = [row("moss", "ask-one")]; draw();
    await flush(500);
    expect(kind()).toBe("ask");
  });
});

describe("an answer no bot read before Murage closed", () => {
  const LOST = { threadId: "t-room", messageId: "ask-old", botId: "moss", source: "Launch checklist", question: "Shall I create the file?", answer: "Yes, create it" };
  it("comes up at the next start with the answer and Send again; nothing goes out before the press, and two presses are one", async () => {
    rows = [];
    lost = [LOST];
    let done!: (value: Response) => void;
    respond = () => new Promise((resolve) => { done = resolve; });
    await start();
    await flush(500);
    expect(kind()).toBe("lost");
    for (const words of ["Moss", "· Launch checklist", "Your answer didn't arrive", "Murage closed before Moss could read it.", "Shall I create the file?", "Yes, create it"]) expect(box()?.textContent).toContain(words);
    await flush(60_000);
    expect(posts()).toEqual([]);
    const press = button("Send again")!;
    await act(async () => { press.click(); press.click(); });
    await flush();
    expect(posts()).toEqual([{ method: "POST", path: "/api/threads/t-room/respond", body: { requestHandle: "q.ask-old", action: "again" } }]);
    await act(async () => { done(Response.json({ ok: true, outcome: "answered", queued: true, text: LOST.answer })); });
    await flush();
    expect(box()?.textContent).toContain("Answered: Yes, create it.");
    await flush(3_000);
    expect(box()).toBeNull();
  });

  it("a waiting question comes first; put aside, it stays away; it could not be sent: said so, and the answer stays", async () => {
    lost = [LOST];
    await start();
    await flush(500);
    expect(box()?.textContent).toContain("Which delivery day should I book?");
    await click(DAYS[0]!);
    await flush(2_000);
    await flush(500);
    expect(kind()).toBe("lost");
    respond = () => Response.json({ error: "no" }, { status: 500 });
    await click("Send again");
    await flush(50);
    expect(box()?.textContent).toContain("Yes, create it");
    expect(box()?.querySelector(".lk-line-bad")?.textContent).toBeTruthy();
    await click("Close");
    await flush(3_000);
    expect(box()).toBeNull();
  });

  it("sent again elsewhere, or forgotten: the card goes by itself; a press that came too late to send anything is not told as sent", async () => {
    rows = [];
    lost = [LOST];
    await start();
    await flush(500);
    expect(kind()).toBe("lost");
    respond = () => Response.json({ error: "This question's answer could not be sent.", code: "answer_unavailable" }, { status: 409 });
    await click("Send again");
    await flush(50);
    expect([kind(), box()?.querySelector(".lk-line-bad")?.textContent]).toEqual(["lost", expect.stringContaining("could not be sent")]);
    lost = [];
    await act(async () => { emitInboxChanged(); });
    await flush(500);
    expect(box()).toBeNull();
  });

  it("the words this window kept for a busy bot are dropped once the answer's line is in the chat", () => {
    rememberCardAnswer("c9", "secret plan");
    expect(sentCardAnswer("c9")).toBe("secret plan");
    cardAnswerLines([{ id: "c9", role: "bot", kind: "options", at: 1, card: question("c9", { answered: "answer" }) }, { id: "l9", role: "user", kind: "text", at: 2, text: "secret plan", sendId: "ask-c9", queueId: "answer-c9-1" }] as unknown as Message[]);
    expect(sentCardAnswer("c9")).toBeUndefined();
  });

  it("in the room: the card says so under the answer until it is sent again; both lines stand on the card", () => {
    const card = { id: "c", role: "bot", kind: "options", at: 1, card: question("c", { answered: "answer" }) };
    const line = { id: "l", role: "user", kind: "text", at: 2, text: "Yes", sendId: "ask-c", queueId: "answer-c-1" };
    const stop = { id: "restart-stop-r", role: "bot", kind: "activity", at: 3, tool: { name: "Stopped" }, resendOf: { messageId: "l", threadId: "t", botId: "moss" } };
    const of = (...messages: unknown[]) => { const { onCard, words, lost: left } = cardAnswerLines(messages as Message[]); return [[...onCard], [...words], [...left]]; };
    expect(of(card, line, stop)).toEqual([["l"], [["c", "Yes"]], ["c"]]);
    expect(of(card, line, { ...stop, resendUsed: true }, { ...line, id: "l2", sendId: "ask-c-r1", queueId: "answer-c-2" })).toEqual([["l", "l2"], [["c", "Yes"]], []]);
  });
});

describe("it never takes focus, takes no press at first, and two devices give one answer", () => {
  it("comes up without taking focus; its shortcut moves in, digits pick only then, Escape puts it aside and gives focus back", async () => {
    await start();
    const area = document.querySelector("textarea")!;
    area.focus();
    await flush(500);
    expect(document.activeElement).toBe(area);
    act(() => { press("1", area); });
    expect(posts()).toEqual([]);
    act(() => { press("Y", area, { ctrlKey: true, shiftKey: true }); });
    expect(box()!.contains(document.activeElement)).toBe(true);
    act(() => { press("Escape"); });
    expect(box()).toBeNull();
    expect(document.activeElement).toBe(area);
  });

  it("a digit answers once the keyboard is in the card, and focus goes back after it", async () => {
    await start();
    const area = document.querySelector("textarea")!;
    area.focus();
    await flush(500);
    act(() => { press("Y", area, { metaKey: true, shiftKey: true }); });
    await act(async () => { press("2"); });
    await flush();
    expect(posts()[0]?.body).toMatchObject({ answers: [{ optionHandles: ["o.0.1"] }] });
    expect(document.activeElement).toBe(area);
  });

  it("takes no press in its first 400 ms, and none for 400 ms when the next one comes up", async () => {
    cards.set("ask-two", question("ask-two"));
    rows = [row("moss", "ask-one"), row("quill", "ask-two")];
    await start();
    expect(kind()).toBe("ask");
    expect(box()!.hasAttribute("data-quiet")).toBe(true); // answer-card.css: the press goes to what lies under it
    await click(DAYS[0]!);
    expect(posts()).toEqual([]);
    await flush(400);
    await click(DAYS[0]!);
    expect(posts()).toHaveLength(1);
    await flush(2_000);
    await click(DAYS[0]!);
    expect(posts()).toHaveLength(1);
    await flush(400);
    await click(DAYS[0]!);
    expect(posts()).toHaveLength(2);
  });

  it("another device was first: this press gives no second answer, and the card says which one won", async () => {
    respond = (card) => { settle(card, { answered: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.2"] }] }); return Response.json({ error: "This question was already settled.", code: "already_settled" }, { status: 409 }); };
    await start();
    await flush(500);
    await click(DAYS[0]!);
    await flush(20);
    expect(posts()).toHaveLength(1);
    expect(kind()).toBe("elsewhere");
    expect(box()?.textContent).toContain("Wednesday 14 January");
  });

  it("two presses on one card are one answer", async () => {
    let done!: (value: Response) => void;
    respond = () => new Promise((resolve) => { done = resolve; });
    await start();
    await flush(500);
    await click(DAYS[0]!);
    await click(DAYS[1]!);
    expect(posts()).toHaveLength(1);
    await act(async () => { settle("ask-one", { answered: "answer" }); done(Response.json({ ok: true })); });
    await flush();
    expect(kind()).toBe("done");
  });
});

it("a room's question names the bot and the room", () => {
  expect(waitingAsks([{ ...row("moss", "m"), source: "Website relaunch · Launch checklist" }], [{ id: "moss", name: "Moss" }])[0]).toMatchObject({ name: "Moss", chat: "Website relaunch · Launch checklist" });
});

it("R2 paging protects the next answer for 400 ms", async () => {
  cards.set("ask-two", question("ask-two"));
  rows.push(row("quill", "ask-two"));
  await start();
  await flush(500);
  await click("Next question");
  await flush(399);
  await click(DAYS[0]!);
  expect(posts()).toHaveLength(0);
  await flush(1);
  await click(DAYS[0]!);
  expect(posts().map(call => call.body?.requestHandle)).toEqual(["q.ask-two"]);
});

it("R2 held claim never reports a running bot", async () => {
  respond = id => {
    settle(id, { answered: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] });
    return Response.json({ error: "Held", code: "answer_held", outcome: "held", noticeCode: "refused" }, { status: 409 });
  };
  await start();
  await flush(500);
  await click(DAYS[0]!);
  expect(box()?.textContent).toContain("Your answer was not sent.");
  expect(box()?.textContent).not.toContain("carried on");
  expect(button("Open the chat")).toBeTruthy();
});

it("R2 accepted answer with a lost reply offers a look without claiming failure", async () => {
  respond = id => { settle(id, { answered: "answer" }); throw new TypeError("Connection lost"); };
  await start();
  await flush(500);
  await type("Keep this answer");
  await click("Answer");
  expect(box()?.textContent).toContain("Not sure it arrived.");
  expect(box()?.textContent).not.toContain("not sent");
  expect(box()?.textContent).toContain("Keep this answer");
  expect(button("Open the chat")).toBeTruthy();
  expect(posts()).toHaveLength(1);
});

it.each([false, true])("R2 late recovery after empty or failed Inbox read (%s)", async failed => {
  rows = [];
  if (failed) {
    const fetchPage = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      String(path).includes("/api/inbox") && !lost.length ? Response.json({}, { status: 503 }) : fetchPage(path, init));
  }
  await start();
  await flush(500);
  lost = [{ threadId: "t-room", messageId: "q", botId: "moss", source: "Team", question: "Which?", answer: "Friday" }];
  await act(async () => { emitInboxChanged(); });
  await flush(500);
  expect(kind()).toBe("lost");
  expect(posts()).toHaveLength(0);
});

it.each([
  ["sent", "Your answer was sent."], ["waiting", "Moss gets it after its current work."],
  ["read", "Moss has carried on."], ["unread", "It may not have read this before it finished."],
  ["unknown", "Not sure it arrived."], ["refused", "Your answer was not sent."],
])("R2 server receipt %s determines the notice", async (answerState, line) => {
  respond = () => Response.json({ ok: true, outcome: "answered", answerState });
  await start();
  await flush(500);
  await click(DAYS[0]!);
  expect(box()?.textContent).toContain(line);
  if (answerState !== "read") expect(box()?.textContent).not.toMatch(/carries on|carried on/);
});

it.each([
  ["Don't allow", "allowed-once", "Approved"],
  ["Allow once", "rejected", "Denied"],
])("a late %s shows the decision already accepted by the server (%s)", async (press, outcome, won) => {
  cards = new Map([["ok-one", request("ok-one")]]);
  rows = [row("moss", "ok-one")];
  respond = () => Response.json({ ok: true, outcome });
  await start();
  await flush(500);
  await click(press);
  expect(box()?.textContent).toContain(`Answered: ${won}.Your answer was sent.`);
});

// /respond includes service cards, ordinary permissions and question or routine replies.
it.each([
  ["Approved", ["approved", "added", "allowed", "allowed-once"]],
  ["Denied", ["denied", "declined", "rejected"]],
  ["Still waiting", ["unavailable", "card", "renewed", "changed", "refresh", "waiting_sibling", "retry_later"]],
  ["Answered", ["answered", "skipped", "sent-as-message", "held", "undone", "wait", "switched", "done",
    "edited", "not_offered", "settled", "stale", "unexpected", undefined]],
] as const)("approval replies say %s independently of the button", async (label, outcomes) => {
  for (const outcome of outcomes) {
    const id = "approval-" + outcome;
    cards = new Map([[id, request(id)]]);
    rows = [row("moss", id)];
    respond = () => Response.json({ ok: true, outcome });
    await start();
    await flush(500);
    await click(label === "Approved" || label === "Answered" ? "Don't allow" : "Allow once");
    if (label === "Still waiting") {
      expect(box()?.querySelector("[role=alert]")?.textContent, outcome).toBe(label);
      expect(kind()).toBe("ask");
      respond = () => Response.json({ ok: true, outcome: "rejected" });
      await click("Don't allow");
      expect(box()?.textContent).toContain("Answered: Denied.");
    } else {
      expect(box()?.querySelector("[role=status]")?.textContent, outcome).toBe(label === "Answered" ? "Answered." : `Answered: ${label}.Your answer was sent.`);
    }
    cleanup();
  }
});
