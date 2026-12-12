// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.26 D9 "never sent without a tap": the REAL Composer mounted in jsdom with a settled bot reply. The "Suggested next" chips
// show above an empty box, and nothing is sent until the owner taps one; the tap sends exactly that step once, through the
// composer's own send() and the REAL StoreProvider's delivery outbox, observed as the POST /api/bots/:id/messages it makes. A draft
// in the box hides the chips, so a tap can never replace or send what the owner typed. Only fetch/EventSource (the network) and
// desktop-only widgets are stubbed; the chip read is answered as the route answers.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { StoreProvider, type Bot } from "../state/store";
import { Composer } from "./Composer";

vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin", label: "Desktop" } } }),
}));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

const STEPS = ["Yes, add the tests", "Not now"];
// A draft journal outlives a test, so each test gets its own bot (and thread).
let seq = 0;
const chat = () => {
  const id = `sn${++seq}`;
  return { id, name: "Nova", threadId: `th-${id}`, busy: false, tasks: [], modelSelection: { instanceId: "inst1" },
    messages: [
      { id: "m1", at: 1, role: "user", kind: "text", text: "Add a login page" },
      { id: "m2", at: 2, role: "bot", kind: "text", text: "Done. Want me to add the tests?", from: { botId: id, name: "Nova" } },
    ] } as unknown as Bot;
};
// What reached the network: every request, and the message POSTs' (bot, text).
let requests: Array<{ url: string; method: string; body?: string }> = [];
const sends = () => requests.filter((r) => r.method === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(r.url))
  .map((r) => ({ botId: decodeURIComponent(r.url.split("/api/bots/")[1]!.split("/")[0]!), text: (JSON.parse(r.body ?? "{}") as { text?: string }).text }));
const reads = () => requests.filter((r) => r.url.endsWith("/suggested-next")).map((r) => [r.url.replace(/^https?:\/\/[^/]+/, "")]);
class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) {}
  close() {}
}
const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } }));
const chipButtons = () => [...document.querySelectorAll<HTMLButtonElement>("[data-composer] [data-suggested-next] button")];
const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
const flush = async () => {
  await act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
};

let current: Bot;
let restore: () => void;
async function start() {
  current = chat();
  mount(h(StoreProvider, null, h(Composer, { key: current.threadId, bot: current })));
  await flush();
}

beforeAll(() => {
  restore = installDOMHarness();
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  requests = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    requests.push({ url, method, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (url.endsWith("/suggested-next")) return json({ messageId: "m2", suggestions: STEPS });
    if (method === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(url)) return json({ accepted: true, message: { id: "sent-1" } });
    if (url.includes("/api/bots?view=sidebar")) return json({ bots: [], groups: [] });
    return json({});
  }) as typeof fetch);
  try { localStorage.clear(); } catch { /* none */ }
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("shows the steps above an empty box and sends nothing until a tap; the tap sends exactly that step, once, to this bot", async () => {
  await start();
  expect(reads().map(([path]) => path)).toEqual([`/api/threads/${current.threadId}/suggested-next`]);
  expect(sends(), "showing steps POSTs nothing").toEqual([]);
  expect(chipButtons().map((button) => button.textContent), "the newest reply's steps show as chips").toEqual(STEPS);
  expect(document.querySelector("[data-composer] [data-suggested-next]")?.textContent).toContain("Suggested next · Nova");
  await act(async () => { chipButtons()[0]!.click(); });
  await flush();
  expect(sends().map(({ botId, text }) => ({ botId, text })), "one tap = one POST of that step").toEqual([{ botId: current.id, text: STEPS[0] }]);
});

it("a draft in the box hides the chips, so a tap can never replace or send what the owner typed", async () => {
  await start();
  expect(chipButtons().map((button) => button.textContent), "empty box: the chips show").toEqual(STEPS);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), "my own words");
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  expect(chipButtons(), "a typed draft: no chips").toEqual([]);
  expect(textarea().value).toBe("my own words");
  expect(sends()).toEqual([]);
});
