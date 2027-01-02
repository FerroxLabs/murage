// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// 1.0.25 S-e (arbiter fd-stopexact10, MAIN-RULING :16548, placement per the q1025-lateseal stage-3 completion): a send the server
// decided after its close sealed messages.db, never dispatched, is answered 202 queued with noticeCode savedForRestart
// (server/index.ts admitDirectSend). The owner reads why under the queued chip, the way a refused line carries its reason
// (ComposerQueuedMessages refusedQueuedRow), never a bare chip.
// Through the production path: the owner's "send" goes through StoreProvider's outbox (deliveryRef.current.submit), the server's answer
// comes back over fetch, the receipt puts the line in pendingQueued, and the Composer's QueuedComposerMessages draws that list.
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error Native ESM has no declaration file.
import * as engine from "../../electron/server-follow.mjs";
import { CHALLENGE_PATTERN, PROOF_CHALLENGE_HEADER, computeProof, newChallenge, proofKeyOf } from "../../shared/boot-proof.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useEffect } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { QueuedComposerMessages } from "../components/ComposerQueuedMessages";
import { sentCardAnswer } from "../lib/card-answer-line";
import { QuestionCard } from "../components/QuestionCard";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "./store";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
class Stream {
  static latest: Stream | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object, lastEventId: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const SAVED = (JSON.parse(readFileSync(join(process.cwd(), "src/locales/en.json"), "utf8")) as Record<string, string>)["sendNotice.savedForRestart"]!;
let answer: Record<string, unknown> = {};
let posted = 0;
const LINE = "the line sent as Murage closes";
// every owner press whose 2xx queued answer becomes a pending chip (store.tsx pendingQueued sites), each through its own route
const PRESSES = {
  send: { route: "/api/bots/bot-saved/messages", action: { type: "send", botId: "bot-saved", threadId: "thread-saved", text: LINE } },
  respondWidget: { route: "/api/threads/thread-saved/widgets/widget-saved/respond", action: { type: "respondWidget", threadId: "thread-saved", widgetId: "widget-saved", ref: "choice" } },
  answerQuestion: { route: "/api/threads/thread-saved/respond", action: { type: "answerQuestion", threadId: "thread-saved", requestId: "request-saved", behavior: "answer" } },
  sendQuestionAsMessage: { route: "/api/threads/thread-saved/respond", action: { type: "sendQuestionAsMessage", botId: "bot-saved", threadId: "thread-saved", requestId: "request-saved", text: LINE, answers: [] } },
} as const;
let press: keyof typeof PRESSES = "send";
// the server's own "sends" frame (send-store notify on accept) lists the waiting line, still "sending" to it, before the late answer arrives
let frameFirst = false;
// the same frame delivered and applied while the POST is still unanswered (the answer comes after the seal)
let frameBefore = false;
let release: (() => void) | null = null;
const SENDING_FRAME = () => ({ kind: "sends", threadId: "thread-saved", pending: [{ queueId: answer.queueId, text: LINE, state: "sending" }] });

function Probe({ go, card }: { go: boolean; card?: string }) {
  const { state, dispatch } = useStore();
  useEffect(() => {
    if (!go) return;
    dispatch(card
      ? { ...PRESSES.answerQuestion.action, displayAction: { requestHandle: card, action: "answer", answers: [] } }
      : PRESSES[press].action as Parameters<typeof dispatch>[0]);
  }, [go, card, dispatch]);
  return createElement(QueuedComposerMessages, { items: state.pendingQueued["thread-saved"] ?? [], onCancel: () => {} });
}

beforeEach(() => {
  posted = 0;
  frameFirst = false;
  frameBefore = false;
  release = null;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith(PRESSES[press].route) && init?.method === "POST") {
      posted++;
      if (frameFirst) act(() => { Stream.latest?.send(SENDING_FRAME(), "s:2"); });
      if (frameBefore) return new Promise<Response>((resolve) => { release = () => resolve(Response.json(answer, { status: 202 })); });
      return Response.json(answer, { status: press === "send" ? 202 : 200 });
    }
    return Response.json({ bots: [], groups: [] });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const browserFetch = globalThis.fetch;
const nonce = newChallenge();
const ours: string = engine.launchIdOf(nonce);
it.each([
  { name: "blocks another launch holding the port", launch: "launch-other" },
  { name: "blocks a listener without a launch", launch: "" },
  { name: "blocks an open question at another launch", launch: "launch-other", open: true },
  { name: "blocks an unknown desktop launch", launch: ours, unknown: true },
  { name: "blocks a copied launch without proof", launch: ours, fault: "unsigned" },
  { name: "blocks a stale proof for another challenge", launch: ours, fault: "stale" },
  { name: "blocks an open question with a wrong-key proof", launch: ours, fault: "invalid", open: true },
  { name: "blocks a signed body for another launch", launch: ours, fault: "launch" },
  { name: "blocks a launch retired while its signed reply is in flight", launch: ours, fault: "retired" },
  { name: "blocks a signed non-static engine", launch: ours, fault: "static" },
  { name: "blocks a proof signed for a different status", launch: ours, fault: "status" },
  { name: "blocks an oversized health response", launch: ours, fault: "size" },
  { name: "blocks malformed health JSON", launch: ours, fault: "json" },
  { name: "blocks a replacement connection after verification", launch: ours, close: true },
  { name: "keeps a late answer editable without reposting it after the engine restarts on another port", launch: ours, restart: true },
  { name: "posts a late answer once on the verified socket", launch: ours },
])("$name", async ({ launch, open, unknown, close, restart, fault }) => {
  const deliver = launch === ours && !unknown && !close && !fault;
  const secret = newChallenge();
  let wire = "";
  let current = nonce;
  const posts: { url: string; body: unknown }[] = [];
  const unrelated: string[] = [];
  const probes: unknown[] = [];
  let verified: import("node:net").Socket | undefined;
  const server = createServer(async (req, res) => {
    let bytes = "";
    req.setEncoding("utf8");
    for await (const chunk of req) bytes += chunk;
    if (launch && !(restart && req.method === "POST")) res.setHeader("x-murage-launch", launch);
    if (req.method === "POST") {
      if (!deliver || req.socket !== verified || (restart && posts.length)) unrelated.push(bytes);
      posts.push({ url: req.url!, body: JSON.parse(bytes) });
      if (restart) res.statusCode = 404;
    } else {
      verified = req.socket;
      probes.push([req.method, req.url, bytes, req.headers["x-murage-surface-secret"]]);
      if (close) res.setHeader("connection", "close");
      if (fault === "retired") current = "";
      if (fault === "json") return res.end("{");
      const challenge = req.headers[PROOF_CHALLENGE_HEADER];
      const health = { app: "murage", pid: 7, launch: fault === "launch" ? engine.launchIdOf(newChallenge()) : ours, static: fault !== "static" };
      const proof = fault !== "unsigned" && typeof challenge === "string" && CHALLENGE_PATTERN.test(challenge)
        ? computeProof(proofKeyOf(fault === "invalid" ? newChallenge() : nonce), fault === "stale" ? newChallenge() : challenge,
          { status: fault === "status" ? 503 : 200, pid: health.pid, launch: health.launch, isStatic: health.static, upgrading: false })
        : undefined;
      if (fault === "size") res.write(" ".repeat(1024 * 1024));
      return res.end(JSON.stringify({ ...health, proof }));
    }
    res.end(restart ? '{"error":"no such route"}' : '{"ok":true}');
  });
  server.on("connection", socket => socket.on("data", chunk => { wire += chunk; }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  let pending: Promise<unknown> | undefined;
  vi.stubGlobal("muragebox", {
    serverLaunch: unknown ? "" : ours,
    postQuestion: (path: string, body: string) => pending = engine.postQuestion({ port, launch: ours, nonce: () => current, secret }, path, body),
  });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return pending = browserFetch(`http://127.0.0.1:${port}${url}`, init);
    return Response.json({
      bots: [], groups: [], instances: [], routines: [], runs: [], webhooks: [], surface: "desktop", composio: {},
    }, { headers: { "x-murage-launch": ours } });
  });
  try {
    const { container } = mount(createElement(StoreProvider, null, createElement(QuestionCard, {
      threadId: "t1", groupId: "g1",
      message: { id: "card-1", role: "bot", kind: "options", at: 1, card: {
        title: "Question", subtitle: "", options: [], requestHandle: "q.card-1", expired: !open,
        questions: [{ id: "q.0", question: "Which day?", options: [], multiSelect: false, allowOther: true }],
      } },
    })));
    await flush(500);
    const input = container.querySelector("input")!;
    const send = () => [...container.querySelectorAll("button")].find(b => b.textContent === (open ? "Send answer" : "Send as a message"))!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Friday");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => send().click());
    await flush();
    await act(async () => { await pending; });
    await flush(20_000);
    expect.soft(wire.includes(nonce)).toBe(false);
    expect.soft(wire.includes("Friday")).toBe(deliver);
    expect.soft(wire.includes(secret)).toBe(deliver);
    expect.soft(unrelated.join("")).toBe("");
    expect.soft(posts).toHaveLength(deliver ? 1 : 0);
    if (deliver) {
      expect(posts[0]).toMatchObject({ url: "/api/threads/t1/respond", body: { sentAsMessage: true, answers: [{ other: "Friday" }] } });
    }
    expect(probes).toEqual(unknown ? [] : [["GET", "/api/health", "", undefined]]);
    if (!deliver || restart) {
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/^Murage is reconnecting/);
      expect(container.querySelector("input")?.value).toBe("Friday");
      const retry = open ? [...container.querySelectorAll("button")].find(button => button.textContent === "Send again")! : send();
      expect(retry.disabled).toBe(false);
      if (open) expect(container.querySelector(".question-status")?.textContent).toContain("Answer not sent");
    } else {
      expect(container.querySelector('[role="alert"]')).toBeNull();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const sendAndRead = async (card?: string) => {
  const view = mount(createElement(StoreProvider, null, createElement(Probe, { go: false })));
  await flush(500);
  view.rerender(createElement(StoreProvider, null, createElement(Probe, { go: true, card })));
  await flush(500);
  if (frameBefore) {
    act(() => { Stream.latest?.send(SENDING_FRAME(), "s:2"); });
    await flush(50);
    release?.();
    await flush(500);
  }
  const stack = document.querySelector("[data-queued-stack]");
  return { posted, chip: stack?.textContent?.includes(LINE) ?? false, notice: document.querySelector("[data-testid=saved-send]")?.textContent ?? null };
};

it.each(Object.keys(PRESSES) as Array<keyof typeof PRESSES>)("SAVED-FOR-RESTART %s: the queued answer with noticeCode savedForRestart shows the saved words under the queued chip", async (which) => {
  press = which;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", text: LINE, noticeCode: "savedForRestart" };
  // 2e9e3cf756: the receipt drops the code, so the chip stands alone (notice null)
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it("SAVED-FOR-RESTART-AFTER-FRAME: the server's sends frame lists the line (sending) before the saved 202 arrives: the words still show under the chip", async () => {
  press = "send";
  frameFirst = true;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", noticeCode: "savedForRestart" };
  // 68d49fb0a4: the reducer finds the queueId already listed and drops the notice (and the line stays "sending")
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it("SAVED-FOR-RESTART-FRAME-BEFORE: the server's sends frame (sending) is applied while the POST is unanswered; the saved 202 then arrives: the words show under the chip", async () => {
  press = "send";
  frameBefore = true;
  answer = { ok: true, queued: true, queueId: "queue-saved", threadId: "thread-saved", noticeCode: "savedForRestart" };
  // 68d49fb0a4: the reducer finds the queueId already listed and returns the state unchanged (the notice is dropped)
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: SAVED });
});

it.each(Object.keys(PRESSES) as Array<keyof typeof PRESSES>)("QUEUED-PLAIN %s: a queued answer with no notice shows the chip alone (the saved words never appear for an ordinary wait)", async (which) => {
  press = which;
  answer = { ok: true, queued: true, queueId: "queue-plain", threadId: "thread-saved", text: LINE };
  expect(await sendAndRead()).toEqual({ posted: 1, chip: true, notice: null });
});

it("answerQuestion keeps the answer on the displayed card when the request id differs and the card is no longer loaded", async () => {
  press = "answerQuestion";
  answer = { ok: true, queued: true, queueId: "queue-card", threadId: "thread-saved", text: LINE };
  expect(await sendAndRead("q.displayed")).toEqual({ posted: 1, chip: false, notice: null });
  expect(sentCardAnswer("displayed")).toBe(LINE);
});

it.each(["before", "after"])("a held answer stays visibly unsent when the card settles %s the 409", async order => {
  let refuse!: () => void;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/threads/thread-saved/respond") && init?.method === "POST") {
      posted++;
      await new Promise<void>(resolve => { refuse = resolve; });
      return Response.json({ code: "answer_held", outcome: "held", answerState: "refused", noticeCode: "refused", error: "Held" }, { status: 409 });
    }
    return Response.json({ bots: [], groups: [] });
  });
  const show = (answered?: string) => createElement(StoreProvider, null, createElement(QuestionCard, {
    threadId: "thread-saved", running: true,
    message: { id: "held", role: "bot", kind: "options", at: 1, card: {
      title: "Question", subtitle: "", options: [], requestHandle: "q.held", answerAsSend: true, answered,
      questions: [{ id: "q.0", question: "Which day?", options: [{ label: "Friday" }, { label: "Monday" }], multiSelect: false, allowOther: true }],
    } },
  }));
  const view = mount(show());
  await flush(500);
  act(() => view.container.querySelector<HTMLButtonElement>('[role="radio"]')!.click());
  await flush();
  expect(posted).toBe(1);
  if (order === "before") view.rerender(show("answer"));
  refuse();
  await flush();
  if (order === "after") view.rerender(show("answer"));
  await flush();
  expect(view.container.querySelector(".question-status")?.textContent).toContain("Answer not sent");
  expect(view.container.querySelector("[role=status]")?.textContent).toBe("Answer not sent");
  expect(view.container.textContent).not.toContain("Send again");
});
