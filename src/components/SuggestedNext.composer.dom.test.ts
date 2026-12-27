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
import { StoreProvider, type Bot, type Group } from "../state/store";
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
      { id: "m2", at: 2, role: "bot", kind: "text", turnTerminal: true, text: "Done. Want me to add the tests?", from: { botId: id, name: "Nova" } },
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
  constructor(readonly url: string) {
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" });
    });
  }
  close() {}
}
const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } }));
const chipButtons = () => [...document.querySelectorAll<HTMLButtonElement>("[data-composer] [data-suggested-next] button")];
const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
const flush = async () => {
  await act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
};

const direct = (bot: Bot, locked = false) => h(StoreProvider, null, h(Composer, { key: bot.threadId, bot, locked }));
let current: Bot;
let restore: () => void;
async function start() {
  current = chat();
  const view = mount(direct(current));
  await flush();
  return view;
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
    if (url.endsWith("/api/config")) return json({ surface: "desktop", composio: {}, profile: { subject: "owner" } });
    if (url.endsWith("/suggested-next")) return json({ messageId: "m2", suggestions: STEPS });
    if (url.includes("/postable-venues")) return json({ venues: [{ venueId: "room", name: "Team" }] });
    if (method === "POST" && /\/api\/(?:bots|groups)\/[^/]+\/messages$/.test(url)) return json({ accepted: true, message: { id: "sent-1" } });
    if (url.includes("/api/bots?view=sidebar")) return json({ bots: [], groups: [] });
    if (url.endsWith("/api/config")) return json({ surface: "desktop", composio: {} });
    if (url.endsWith("/api/instances")) return json({ instances: [] });
    if (url.endsWith("/api/routines")) return json({ routines: [], runs: [] });
    if (url.endsWith("/api/webhooks")) return json({ webhooks: [] });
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

it("only offers steps on the visible branch, when its reply settles even if busy cleared first", async () => {
  const bot = chat();
  const reply = bot.messages[1]!;
  const other = { ...reply, id: "other", text: "Another branch" };
  const branch = (turnTerminal: boolean) => direct({ ...bot, activeLeafId: reply.id,
    messages: [bot.messages[0]!, { ...reply, turnTerminal }, other] });
  const view = mount(branch(false));
  await flush();
  const early = reads().length;
  view.rerender(branch(true));
  await flush();
  expect([early, chipButtons().map(b => b.textContent)]).toEqual([0, STEPS]);
  view.rerender(direct({ ...bot, activeLeafId: other.id, messages: [...bot.messages, other] }));
  await flush();
  expect(chipButtons()).toEqual([]);
});

it("keeps a locked composer, an attachment-only draft and an approval in control of the next message", async () => {
  const view = await start();
  view.rerender(direct(current, true));
  const locked = chipButtons().map(b => b.disabled);
  view.rerender(direct({ ...current, messages: [...current.messages, {
    id: "card", role: "bot", kind: "options", at: 3, card: { requestId: "approval", tool: "edit", subtitle: "Edit?" },
  } as Bot["messages"][number]] }));
  const held = [textarea().disabled, chipButtons().length];
  view.rerender(direct(current));
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { items: [], files: [], types: ["text/plain"], getData: () => "line\n".repeat(20) } });
  await act(async () => { textarea().dispatchEvent(paste); });
  expect({ locked, held, paste: paste.defaultPrevented, text: textarea().value, chips: chipButtons().length, sends: sends() })
    .toEqual({ locked: [true, true], held: [true, 0], paste: true, text: "", chips: 0, sends: [] });
});

it("keeps chat suggestions out of Today's compact box and a post to another conversation", async () => {
  const bot = chat();
  const view = mount(h(StoreProvider, null, h(Composer, { bot, compact: { placeholder: "Tell", sendLabel: "Send" } })));
  await flush();
  const compact = chipButtons().length;
  view.rerender(direct(bot));
  await flush();
  const chatSteps = chipButtons().map(b => b.textContent);
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-venue-post-button]")!.click(); });
  await flush();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-venue-post-menu] [role=menuitem]")!.click(); });
  expect([compact, chatSteps, chipButtons().length, sends()]).toEqual([0, STEPS, 0, []]);
});

it("a room chip never starts a goal and one tap sends only its words to this thread", async () => {
  const member = chat();
  const group = { id: "room", name: "Team", threadId: member.threadId, messages: member.messages, memberIds: [member.id],
    defaultResponder: { kind: "member", botId: member.id }, tasks: [] } as unknown as Group;
  const room = (record: Group) => h(StoreProvider, null, h(Composer, { group: record, members: [member] }));
  const view = mount(room({ ...group, messages: group.messages.map(m => ({ ...m, from: undefined })) }));
  await flush();
  const unnamed = chipButtons().length;
  view.rerender(room(group));
  await flush();
  const goal = document.querySelector<HTMLButtonElement>('button[aria-label="Finish together"]')!;
  await act(async () => { goal.click(); });
  const inGoal = chipButtons().length;
  await act(async () => { goal.click(); });
  const posts = () => requests.filter(r => r.method === "POST" && r.url.endsWith("/messages"));
  expect(posts()).toEqual([]);
  await act(async () => { chipButtons()[0]?.click(); });
  await flush();
  const sent = posts().map(r => {
    const { text, threadId, mode } = JSON.parse(r.body!);
    return [r.url.replace(/^https?:\/\/[^/]+/, ""), threadId, mode, text];
  });
  expect({ unnamed, inGoal, sent }).toEqual({ unnamed: 0, inGoal: 0, sent: [["/api/groups/room/messages", group.threadId, "chat", STEPS[0]]] });
});

it("a tap holds the draft and offers no second send until the first is acknowledged", async () => {
  await start();
  const original = fetch;
  let acknowledge!: () => void;
  const waiting = new Promise<void>(resolve => { acknowledge = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const result = original(input, init);
    if (init?.method === "POST" && String(input).endsWith("/messages")) await waiting;
    return result;
  });
  await act(async () => { chipButtons()[0]?.click(); });
  await flush();
  const pending = [textarea().readOnly, textarea().value, chipButtons().length, sends().length];
  await act(async () => { acknowledge(); });
  await flush();
  expect([pending, textarea().readOnly, sends().length]).toEqual([[true, STEPS[0], 0, 1], false, 1]);
});

it.each(["notes.txt", "archive.dat"])("DAYFIX6 paste treats %s like the file button", async name => {
  await start();
  const file = new File(["a line"], name, { type: "application/octet-stream" });
  if (name === "notes.txt") vi.stubGlobal("muragebox", { getPathForFile: (picked: File) => picked === file ? "/work/notes.txt" : "" });
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { files: [file], items: [], types: ["Files"], getData: () => "" } });
  await act(async () => { textarea().dispatchEvent(paste); });
  await flush();
  expect([paste.defaultPrevented, document.body.textContent?.includes(name), document.body.textContent?.includes("no path on disk"), textarea().value, sends()])
    .toEqual([true, true, name === "archive.dat", "", []]);
});

const transport = globalThis.fetch;
it.each([
  ["offline removal", "Nova", "Fern"],
  ["shared prefix", "Scout: Research", "Scout"],
  ["literal at sign", "Scout: Research", "@Scout"],
])("room Continue targets only the card member after %s", async (scenario, name, peer) => {
  const { launchVerificationServer } = await import("../../scripts/control-murage.ts");
  const { Transcript } = await import("./GroupView");
  const { browserUnavailableActivityName } = await import("../../shared/browser-unavailable");
  const { codedBrowserReason } = await import("../../shared/browser-choice-eligibility");
  const phone = await import("@/lib/phone-client");
  const device = vi.spyOn(phone, "isPhoneClient").mockReturnValue(true);
  const server = await launchVerificationServer(process.env);
  try {
    const { secret } = await (await transport(server.info.url + "/api/desktop-secret")).json();
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const request = async (path: string, method = "GET", body?: unknown) => {
      const response = await transport(server.info.url + path, { method, headers, body: JSON.stringify(body) });
      expect(response.ok, path).toBe(true);
      return response.json();
    };
    const other: Bot = (await request("/api/bots", "POST", { name: peer })).bot;
    const member: Bot = { ...(await request("/api/bots", "POST", { name })).bot, browserMode: "chrome-extension", browserExtensionProfileId: "first", useMyChrome: true };
    const members = [other, member];
    const group: Group = (await request("/api/groups", "POST", { name: "Team", memberIds: members.map(b => b.id),
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: other.id } } })).group;
    const path = `/api/groups/${group.id}`;
    const messages: Group["messages"] = [{ id: crypto.randomUUID(), role: "bot", kind: "activity", at: 1,
      from: { botId: member.id, name, color: member.color }, tool: { name: browserUnavailableActivityName(codedBrowserReason("host_offline", "offline", 0)), ok: true } }];
    const original = fetch, removed = scenario === "offline removal";
    const attempts: Array<{ text: string; responderId?: string; sendId: string }> = [];
    let status: number | undefined, retried = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/bots?view=sidebar")) return json({ bots: members, groups: [group] });
      if (url.endsWith("/browser-extension")) return json({ profiles: [{ profileId: "first" }], bindings: [] });
      if (url.endsWith("/api/forget-stamp")) return transport(server.info.url + url, { headers });
      if (init?.method !== "POST" || !url.startsWith(path + "/messages")) return original(input, init);
      attempts.push(JSON.parse(String(init.body)));
      if (removed && attempts.length === 1) {
        // The phone loses this POST before admission. Desktop changes the idle room while it is away.
        await request(path, "PATCH", { memberIds: [other.id] });
        throw new TypeError("Failed to fetch");
      }
      retried = url.includes("?autoRetry=");
      const response = await transport(server.info.url + url, { ...init, headers });
      status = response.status;
      return response;
    });
    mount(h(StoreProvider, null, h(Transcript, { group, members, messages, transcript: messages, onReply: vi.fn(),
      scrollRef: { current: null }, followRef: { current: false }, follow: false }), h(Composer, { group, members })));
    await flush();
    // The phone has synced this home before losing connectivity.
    const { readForgetStamp } = await import("../state/store");
    expect((await readForgetStamp()).kind).toBe("stamp");
    const button = document.querySelector<HTMLButtonElement>("[data-browser-act]");
    expect(button?.textContent).toBe("Continue");
    await act(async () => { button!.click(); });
    await flush();
    if (attempts.length) await act(async () => { await expect.poll(() => status, { timeout: 15_000 }).toBeDefined(); });
    const rows = async () => (await request(`/api/threads/${group.threadId}/messages?limit=100`)).messages as Group["messages"];
    if (status === 202) {
      await expect.poll(async () => (await rows()).some(m => m.role === "bot" && m.kind === "text"), { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => {
        const room = (await request("/api/bots?messages=0")).groups.find((g: Group) => g.id === group.id);
        return !room.working && !room.busyBotId;
      }, { timeout: 20_000 }).toBe(true);
    }
    const saved = await rows();
    const replies = saved.filter(m => m.role === "bot" && m.kind === "text").map(m => m.from?.botId);
    expect({ status, replies, owner: saved.filter(m => m.role === "user").map(m => m.text), retried, attempts }).toEqual({
      status: removed ? 409 : 202, replies: removed ? [] : [member.id], owner: removed ? [] : ["Continue"], retried: removed,
      attempts: Array(removed ? 2 : 1).fill({ text: "Continue", responderId: member.id, mode: "chat", threadId: group.threadId, sendId: attempts[0]?.sendId }),
    });
  } finally { cleanup(); device.mockRestore(); await server.close(); }
}, 90_000);
