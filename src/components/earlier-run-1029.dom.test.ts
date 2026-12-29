// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// A message that waits behind an earlier run (designs projects-cards-1, SPEC section 3): the real store and message box over a stand-in
// server. The window sends nothing itself, says only what the server knows, and gives the words back on Cancel. The server's half, with
// Murage killed between the check and the send: server/earlier-run-1029-api.test.ts.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { DRAFT_VERIFY_WINDOW_MS, draftKey, readComposerDraft, setDraftSubject } from "../lib/drafts";
import { StoreProvider, useStore } from "../state/store";
import { Composer } from "./Composer";
import { EarlierRunLine } from "./EarlierRunCard";

vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

type Call = { method: string; path: string; body?: Record<string, unknown> };
let queue: Array<{ queueId: string; text: string; state: string; sendId: string; at: number }>;
let waiting: boolean;
let answers: string[];
let history: Array<Record<string, unknown>>;
let calls: Call[];
let check: () => Response | Promise<Response>;
let stop: () => Response | Promise<Response>;
let remove: (queueId: string) => Response;
let state: ReturnType<typeof useStore>["state"];
let restore: () => void;
class Stream {
  static latest: Stream;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
}
let round = 0; // the small line is kept by send id, so each case has its own
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const line = (n: number, text: string) => ({ queueId: `queue-${n}`, text, state: "queued", sendId: `send-${round}-${n}`, at: n });

function Probe() {
  ({ state } = useStore());
  const bot = state.bots.find((one) => one.id === "moss");
  // as the chat does: the small line belongs to a message that is in the chat
  const landed = (bot?.messages ?? []).filter((message) => message.role === "user");
  return h("div", null, bot && h(Composer, { bot, busy: false } as Parameters<typeof Composer>[0]), landed.map((message) => h(EarlierRunLine, { key: message.id, sendId: message.sendId })));
}
let seq = 1;
const event = async (body: Record<string, unknown>) => { seq += 1; await act(async () => { Stream.latest.onmessage?.({ data: JSON.stringify(body), lastEventId: `seq:${seq}` }); }); await flush(20); };
/** The chat's own queue sent the message. */
const lands = (n: number) => { const row = queue.find((one) => one.queueId === `queue-${n}`)!; queue = queue.filter((one) => one !== row); if (!queue.length) waiting = false;
  return event({ kind: "message", threadId: "t-moss", message: { id: `m-${n}`, role: "user", kind: "text", text: row.text, at: 10 + n, queueId: row.queueId, sendId: row.sendId } }); };
async function start() {
  seq = 1;
  mount(h(StoreProvider, null, h(Probe)));
  await flush();
  await act(async () => { Stream.latest.onopen?.(); Stream.latest.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" }); });
  await flush(50);
  expect((state.pendingQueued["t-moss"] ?? []).map((entry) => entry.text)).toEqual(queue.map((entry) => entry.text));
}
const card = () => document.querySelector<HTMLElement>("[data-earlier-run]");
const view = () => card()?.dataset.earlierRun;
const said = () => card()?.querySelector("[role=status]")?.textContent;
const button = (name: string) => [...(card()?.querySelectorAll("button") ?? [])].find((one) => one.textContent === name);
const click = async (name: string) => { const one = button(name); if (!one) throw new Error(`no button ${name}: ${card()?.textContent}`); await act(async () => { one.click(); }); await flush(); };
const box = () => document.querySelector("textarea")!;
const under = () => [...document.querySelectorAll("[data-earlier-run-line]")].map((one) => one.textContent);
const sends = () => calls.filter((call) => call.method === "POST" && /\/(messages|send|respond)$/.test(call.path));
const asked = (path: string) => calls.filter((call) => call.method !== "GET" && call.path === `/api/bots/moss/${path}`);
const shows = async () => { await flush(8_000); expect(view()).toBe("waiting"); };

beforeAll(() => {
  restore = installDOMHarness();
  (globalThis as { CSS?: unknown }).CSS ??= { escape: (value: string) => value };
});
afterAll(() => restore());
beforeEach(() => {
  round += 1;
  localStorage.clear();
  setDraftSubject(`owner${round}`); // each case has its own message box
  queue = [line(1, "Add the delivery times to the list.")];
  waiting = true;
  answers = [];
  history = [];
  calls = [];
  check = () => Response.json({ state: "ended" });
  stop = () => Response.json({ ok: true });
  remove = (queueId) => { queue = queue.filter((one) => one.queueId !== queueId); return Response.json({ ok: true }); };
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-05T12:00:00Z"));
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, ...(body ? { body } : {}) });
    if (path.endsWith("/api/config")) return Response.json({ surface: "desktop", composio: {}, profile: { subject: `owner${round}` } });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [{ id: "moss", name: "Moss", threadId: "t-moss", color: "pink", modelSelection: { instanceId: "engine" }, messages: history, tasks: [] }], groups: [], pendingSends: { "t-moss": queue } });
    if (path.startsWith("/api/bots/moss/earlier-run")) return method === "GET" ? Response.json({ waiting, ...(answers.length ? { answers } : {}) }) : check();
    if (path === "/api/bots/moss/interrupt") return stop();
    const cancelled = /^\/api\/bots\/moss\/queue\/(.+)$/.exec(path)?.[1];
    if (cancelled && method === "DELETE") return remove(cancelled);
    return Response.json({});
  });
});
// Let a final rollback release the shared draft lock before discarding this test’s timers.
afterEach(async () => { await flush(DRAFT_VERIFY_WINDOW_MS); cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a message behind an earlier run", () => {
  it("the card comes up only while the server says an earlier run holds the message, not for an engine that is just closing", async () => {
    waiting = false;
    await start();
    await flush(20_000);
    expect(card()).toBeNull();
    expect(document.querySelector("[data-queued-row]")?.textContent).toContain("Add the delivery times");
    waiting = true;
    await flush(3_000); // one look
    expect(card()).toBeNull();
    waiting = false;
    await flush(9_000);
    expect(card()).toBeNull();
    waiting = true;
    await shows();
    expect(said()).toBe("Your message is waiting for the earlier run to end.Moss never said that its last run finished. Your message is kept.");
    expect(document.querySelector("[data-earlier-run-message]")?.textContent).toBe("Add the delivery times to the list.");
    expect(document.querySelector("[data-queued-row]"), "the message stands there once").toBeNull();
    expect([...card()!.querySelectorAll("button")].map((one) => one.textContent)).toEqual(["Check and continue", "Cancel message"]);
  });

  it("Check and continue, the run is over: the window asks once and sends nothing; the message goes by itself, with the small line under it", async () => {
    let answer!: (response: Response) => void;
    check = () => new Promise((resolve) => { answer = resolve; });
    await start();
    await shows();
    const press = button("Check and continue")!;
    await act(async () => { press.click(); press.click(); });
    await flush();
    expect(view()).toBe("checking");
    expect(said()).toContain("Checking the earlier run…");
    expect(button("Check and continue")).toBeUndefined();
    await flush(2_000);
    await act(async () => { answer(Response.json({ state: "ended" })); });
    await lands(1);
    expect(card()).toBeNull();
    expect(under()).toEqual(["The earlier run had ended. Your message was sent."]);
    expect(asked("earlier-run")).toHaveLength(1);
    expect(sends()).toEqual([]);
    expect(box().value).toBe("");
  });

  it("still going: said so; Stop the earlier run names the waiting message, so the Stop leaves it in line, and it goes by itself", async () => {
    check = () => Response.json({ state: "running" });
    await start();
    await shows();
    await click("Check and continue");
    expect(view()).toBe("still");
    expect(said()).toBe("The earlier run is still going.Moss is still working on an earlier message. Yours goes next, by itself.");
    await click("Stop the earlier run");
    expect(view()).toBe("stopping");
    expect(said()).toContain("Stopping the earlier run…");
    expect(asked("interrupt").map((call) => call.body)).toEqual([{ threadId: "t-moss", queueIds: ["queue-1"] }]);
    await lands(1);
    expect([card(), under(), sends()]).toEqual([null, ["The earlier run was stopped. Your message was sent."], []]);
  });

  it("a slow ended reply leaves only the rest of the ten seconds for the message to leave", async () => {
    check = () => new Promise((resolve) => setTimeout(() => resolve(Response.json({ state: "ended" })), 8_000));
    await start();
    await shows();
    await click("Check and continue");
    await flush(9_999);
    expect(view()).toBe("checking");
    await flush(1);
    expect(view()).toBe("failed");
    expect(sends()).toEqual([]);
  });

  it("an unconfirmed earlier Stop offers another check and never records a stopped run", async () => {
    check = () => Response.json({ state: "running" });
    stop = () => Response.json({ ok: true, unconfirmed: true });
    await start();
    await shows();
    await click("Check and continue");
    await click("Stop the earlier run");
    const retry = view() === "failed" && !!button("Try again");
    await lands(1);
    expect({ retry, receipt: under(), sends: sends() }).toEqual({
      retry: true, receipt: ["The earlier run had ended. Your message was sent."], sends: [],
    });
  });

  it("a Stop that came too late never claims it stopped the earlier run", async () => {
    check = () => Response.json({ state: "running" });
    stop = () => Response.json({ ok: true, stopped: false });
    await start();
    await shows();
    await click("Check and continue");
    await click("Stop the earlier run");
    await lands(1);
    expect(under()).toEqual(["The earlier run had ended. Your message was sent."]);
    expect(sends()).toEqual([]);
  });

  it.each([
    ["no answer within 10 s", () => new Promise<Response>(() => {})],
    ["the server does not know", () => Response.json({ state: "unknown" })],
    ["the server fails", () => Response.json({ error: "no" }, { status: 500 })],
    ["it says ended, but the message does not leave", () => Response.json({ state: "ended" })],
  ])("couldn't check (%s): said so within 10 s, the message is kept, and Try again looks again", async (_why, answer) => {
    check = answer;
    await start();
    await shows();
    await click("Check and continue");
    await flush(10_000);
    expect(view()).toBe("failed");
    expect(said()).toBe("Murage couldn't check the earlier run.Your message is still kept.");
    expect(state.pendingQueued["t-moss"]).toHaveLength(1);
    check = () => Response.json({ state: "running" });
    await click("Try again");
    expect(view()).toBe("still");
    expect(sends()).toEqual([]);
  });

  it("Cancel message: it leaves the line and its words are back in the message box, after what was typed, with its file", async () => {
    queue = [line(1, 'Add the delivery times to the list.\n\n<attached-file path="/files/quotes.xlsx" />')];
    await start();
    await shows();
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "Half a thought"); box().dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
    await click("Cancel message");
    await flush(2_000);
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/bots/moss/queue/queue-1"]);
    expect(box().value).toBe("Half a thought\nAdd the delivery times to the list.");
    expect(readComposerDraft(draftKey("bot:moss:t-moss", `owner${round}`)).att.map((one) => one.kind === "file" && [one.name, one.path])).toEqual([["quotes.xlsx", "/files/quotes.xlsx"]]);
    expect([card(), state.pendingQueued["t-moss"], under(), sends()]).toEqual([null, undefined, [], []]);
    expect(document.activeElement).toBe(box());
  });

  it("Cancel message comes too late, the message has just gone: its words do not come back, so it cannot be sent twice", async () => {
    remove = () => Response.json({ error: "no such queued message", state: "missing" }, { status: 404 });
    await start();
    await shows();
    await click("Cancel message");
    await flush(50);
    expect(box().value).toBe("");
    await lands(1);
    expect([card(), under()]).toEqual([null, ["The earlier run had ended. Your message was sent."]]);
  });

  it("two messages wait: one card under the last, and Cancel gives both back in order", async () => {
    queue = [line(1, "Add the delivery times to the list."), line(2, "Sort it by price.")];
    await start();
    await shows();
    expect(document.querySelectorAll("[data-earlier-run]")).toHaveLength(1);
    expect([...document.querySelectorAll("[data-earlier-run-message]")].map((one) => one.textContent)).toEqual(["Add the delivery times to the list.", "Sort it by price."]);
    expect(said()).toBe("Your 2 messages are waiting for the earlier run to end.Moss never said that its last run finished. Your messages are kept.");
    await click("Cancel messages");
    await flush(50);
    expect(box().value).toBe("Add the delivery times to the list.\nSort it by price.");
  });

  it("the run ends by itself: the card goes, the messages are sent, and one line stands under the last", async () => {
    queue = [line(1, "Add the delivery times to the list."), line(2, "Sort it by price.")];
    await start();
    await shows();
    await lands(1);
    await lands(2);
    expect([card(), under(), asked("earlier-run"), sends()]).toEqual([null, ["The earlier run had ended. Your message was sent."], [], []]);
  });

  it("only the answer to a card waits: the card says so without a message or a Cancel, and Stop names the answer, so it is never a Stop of what waits", async () => {
    queue = [];
    history = [{ id: "ask-1", role: "bot", kind: "options", at: 1, card: { title: "Question", subtitle: "", options: [], requestHandle: "q.ask-1", answerAsSend: true, answered: "answer", questions: [{ question: "Which day?", options: [{ label: "Friday" }] }] } }];
    answers = ["queue-9"];
    check = () => Response.json({ state: "running" });
    await start();
    await shows();
    expect(said()).toContain("Your answer is waiting for the earlier run to end.");
    expect([card()!.querySelectorAll("[data-earlier-run-message]").length, button("Cancel message")]).toEqual([0, undefined]);
    await click("Check and continue");
    await flush(50);
    expect(view()).toBe("still");
    await click("Stop the earlier run");
    expect(asked("interrupt").map((call) => call.body)).toEqual([{ threadId: "t-moss", queueIds: ["queue-9"] }]);
    waiting = false; answers = [];
    await flush(4_000);
    expect(card()).toBeNull();
    const looks = calls.filter((call) => call.path.startsWith("/api/bots/moss/earlier-run")).length;
    await flush(30_000);
    expect(calls.filter((call) => call.path.startsWith("/api/bots/moss/earlier-run")).length, "nothing waits: it stops looking").toBeLessThanOrEqual(looks + 1);
  });

  it("the window is opened again while the message still waits: the card is back", async () => {
    await start();
    await shows();
    cleanup();
    await start();
    await shows();
    expect(button("Check and continue")).toBeDefined();
  });
});

it("R2 Cancel persists the draft before each removal even if a reply is lost", async () => {
  queue = [line(1, "First words"), line(2, "Second words")];
  const saved = () => JSON.parse(localStorage.getItem("murage-dr2:" + draftKey("bot:moss:t-moss", `owner${round}`)) ?? "{}").text;
  const before: string[] = [];
  remove = id => {
    before.push(saved());
    queue = queue.filter(one => one.queueId !== id);
    if (id === "queue-2") throw new TypeError("Connection lost");
    return Response.json({ ok: true });
  };
  await start();
  await shows();
  await click("Cancel messages");
  await flush(500);
  expect([before, saved(), box().value]).toEqual([["First words", "First words\nSecond words"], "First words\nSecond words", "First words\nSecond words"]);
});

it("R2 Cancel keeps the queue when draft storage refuses the words", async () => {
  await start();
  await shows();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  await click("Cancel message");
  await flush(500);
  expect(calls.filter(call => call.method === "DELETE")).toHaveLength(0);
});

it("R2 stale Stop says nothing was stopped", async () => {
  check = () => Response.json({ state: "running" });
  stop = () => Response.json({ ok: true, stopped: false });
  await start();
  await shows();
  await click("Check and continue");
  await click("Stop the earlier run");
  expect(said()).toContain("Nothing was stopped.");
});
