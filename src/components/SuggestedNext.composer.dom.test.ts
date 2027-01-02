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
import { DRAFT_RECORD_PREFIX, draftKey } from "../lib/drafts";
import { Composer } from "./Composer";
import { acceptedSendMatch } from "../../server/send-idempotency";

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
    if (url.endsWith("/api/forget-stamp")) return json({ stamp: "fixture" });
    if (url.endsWith("/suggested-next")) return json({ messageId: "m2", suggestions: STEPS });
    if (url.includes("/postable-venues")) return json({ venues: [{ venueId: "room", name: "Team" }] });
    if (method === "POST" && /\/api\/(?:bots|groups)\/[^/]+\/messages$/.test(url)) {
      const { threadId, sendId, text } = JSON.parse(String(init?.body));
      return json({ threadId, message: { id: "sent-1", threadId, sendId, text, role: "user", kind: "text", at: Date.now() } });
    }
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
  expect(document.querySelector("[data-composer] [data-suggested-next]")?.getAttribute("aria-label")).toBe("Suggested answers");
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

it("shows room chips only with a speaker in chat, never in Goal", async () => {
  const member = chat();
  const group = { id: "room", name: "Team", threadId: member.threadId, messages: member.messages, memberIds: [member.id],
    defaultResponder: { kind: "member", botId: member.id }, tasks: [] } as unknown as Group;
  const room = (record: Group) => h(StoreProvider, null, h(Composer, { group: record, members: [member] }));
  const view = mount(room({ ...group, messages: group.messages.map(m => ({ ...m, from: undefined })) }));
  await flush();
  const unnamed = [chipButtons().length, reads()];
  view.rerender(room(group));
  await flush();
  const goal = document.querySelector<HTMLButtonElement>('button[aria-label="Finish together"]')!;
  await act(async () => { goal.click(); });
  const inGoal = chipButtons().length;
  await act(async () => { goal.click(); });
  await flush();
  expect({ unnamed, inGoal, chat: chipButtons().length, reads: reads(), sent: posts() })
    .toEqual({ unnamed: [0, []], inGoal: 0, chat: 2, reads: [[`/api/threads/${member.threadId}/suggested-next`]], sent: [] });
  await act(async () => { chipButtons()[0]?.click(); });
  await flush();
  const sent = requests.filter(r => r.method === "POST" && r.url.endsWith("/messages")).map(r => {
    const { text, threadId, mode } = JSON.parse(r.body!);
    return [r.url.replace(/^https?:\/\/[^/]+/, ""), threadId, mode, text];
  });
  expect({ unnamed: unnamed[0], inGoal, sent }).toEqual({ unnamed: 0, inGoal: 0, sent: [["/api/groups/room/messages", group.threadId, "chat", STEPS[0]]] });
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

it.each(["notes.txt", "bundle.zip"])("a clipboard file keeps its draft name for %s", async name => {
  await start();
  const file = new File(["text"], name, { type: name.endsWith(".txt") ? "text/plain" : "application/zip" });
  Object.assign(file, { text: async () => "text", arrayBuffer: async () => new ArrayBuffer(4) });
  const network = fetch;
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => input.startsWith("/api/files?")
    ? json({ path: "/fixture/attachments/stored.zip", name, bytes: 4 }) : network(input, init));
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { files: [file], items: [], types: ["Files"], getData: () => "" } });
  await act(async () => { textarea().dispatchEvent(paste); });
  await flush();
  expect([paste.defaultPrevented, document.querySelector("[data-composer]")?.textContent?.includes(name), sends()]).toEqual([true, true, []]);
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
      if (url.includes("/api/bots?view=sidebar")) return json({ bots: members, groups: [group], tasksEpoch: group.recordEpoch });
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

it("typing on an answer starts the owner's own draft and sends nothing", async () => {
  await start();
  const button = chipButtons()[0]!;
  button.focus();
  await act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "V", bubbles: true, cancelable: true })); });
  expect([textarea().value, document.activeElement === textarea(), chipButtons().length, sends()]).toEqual(["V", true, 0, []]);
});

const answer = "@Nova Not now";
const posts = () => requests.filter(r => r.method === "POST" && r.url.split("?")[0]!.endsWith("/messages")).map(r => JSON.parse(r.body!));
const edit = (words: string, caret = words.length) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), words);
  textarea().setSelectionRange(caret, caret);
  textarea().dispatchEvent(new Event("input", { bubbles: true }));
});
const send = () => act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });

function room() {
  const first = chat(), second = chat();
  second.id = "second";
  second.messages[1]!.from!.botId = second.id;
  second.modelSelection.instanceId = "inst2";
  const group = { id: "team", name: "Team", threadId: first.threadId, messages: second.messages, memberIds: [first.id, second.id],
    defaultResponder: { kind: "member", botId: second.id }, tasks: [] } as unknown as Group;
  return { group, members: [first, second] };
}

function pickFirst() {
  edit("@Not now", 1);
  const choices = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Tag a bot"] [role=option]')];
  expect(choices.map(b => b.querySelector(".truncate")?.textContent)).toEqual(["everyone", "Nova", "Nova"]);
  act(() => { choices[1]!.click(); });
  expect(textarea().value).toBe(answer);
}

it.each([true, false])("room chips follow the speaking namesake with setting=%s", async enabled => {
  const props = room();
  const steps = ["Review", "Save", "Print", "Share"];
  const original = fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/api/bots?view=sidebar")) return json({
      bots: props.members.map(bot => ({ ...bot, suggestNextSteps: bot.id === "second" ? enabled : !enabled })), groups: [],
    });
    if (String(input).endsWith("/suggested-next")) return json({ messageId: "m2", botId: "second", suggestions: steps });
    return original(input, init);
  });
  mount(h(StoreProvider, null, h(Composer, props)));
  await flush();
  expect(posts()).toEqual([]);
  expect(chipButtons().map(b => b.textContent)).toEqual(enabled ? steps : []);
  if (!enabled) return;
  expect(document.querySelector("[data-composer] [data-suggested-next]")?.firstElementChild?.textContent).toBe("Suggested next · Nova");
  expect(chipButtons().every(b => b.classList.contains("border-dashed") && !b.disabled)).toBe(true);
  await act(async () => { chipButtons()[3]!.click(); });
  await flush();
  expect(posts()).toMatchObject([{ text: "Share", mode: "chat", threadId: props.group.threadId }]);
  expect(posts()[0]).not.toHaveProperty("responderId");
  expect(requests.find(r => r.url.endsWith("/messages") && r.method === "POST")?.url).toMatch(/\/api\/groups\/team\/messages$/);
});

it.each(["mention", "step"])("holds a room %s until receipt without storing a recipient", async path => {
  const props = room();
  mount(h(StoreProvider, null, h(Composer, props)));
  await flush();
  const original = fetch;
  let acknowledge!: () => void;
  const waiting = new Promise<void>(resolve => { acknowledge = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const result = original(input, init);
    if (init?.method === "POST" && String(input).endsWith("/messages")) await waiting;
    return result;
  });
  const words = path === "step" ? "Not now" : answer;
  if (path === "step") {
    expect(chipButtons().map(b => b.textContent)).toEqual(STEPS);
    act(() => { chipButtons()[1]!.click(); });
  } else {
    pickFirst();
    send();
  }
  await flush();
  const pending = [textarea().value, textarea().readOnly];
  const stored = localStorage.getItem(DRAFT_RECORD_PREFIX + draftKey(`group:team:${props.group.threadId}`, "owner"));
  await act(async () => { acknowledge(); });
  await flush();
  expect(pending).toEqual([words, true]);
  expect(stored).toContain(words);
  expect(JSON.parse(stored!).out.entry).toMatchObject({ text: words, sendId: posts()[0].sendId });
  expect(stored).not.toContain("responderId");
  expect(posts()).toMatchObject([{ text: words, mode: "chat", threadId: props.group.threadId }]);
  expect(posts()[0]).not.toHaveProperty("responderId");
  expect(requests.find(r => r.url.endsWith("/messages") && r.method === "POST")?.url).toMatch(/\/api\/groups\/team\/messages$/);
  expect(textarea().value).toBe("");
});

async function failedRoomAnswer({ committed = false, images = true, suggestion = false } = {}) {
  const props = room();
  const { group } = props;
  const transcript: Parameters<typeof acceptedSendMatch>[0] = [];
  const original = fetch;
  let offline = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const result = original(input, init);
    const url = String(input).split("?")[0]!;
    if (url.endsWith("/api/instances")) return json({ instances: [
      { instanceId: "inst1", capabilities: { images } }, { instanceId: "inst2", capabilities: { images: !images } },
    ] });
    if (url.endsWith("/api/attachments")) return json({ path: "/picture.png", mime: "image/png", bytes: 1 });
    // Idle room commits appear in the transcript but not the queued-send lookup.
    if (url.includes("/api/sends/")) return new Response("{}", { status: 404 });
    if (init?.method !== "POST" || !url.endsWith("/api/groups/team/messages")) return result;
    if (offline && !committed) throw new TypeError("offline");
    const { sendId, text, mode, responderId, replyToId } = JSON.parse(String(init.body));
    if (mode === "goal" && responderId !== undefined) return new Response("{}", { status: 400 });
    const prior = acceptedSendMatch(transcript, sendId, text, replyToId, mode, responderId);
    if (prior.kind === "conflict") return new Response("{}", { status: 409 });
    const message = prior.kind === "match" ? prior.message : {
      id: `row-${transcript.length}`, at: Date.now(), role: "user" as const, kind: "text" as const,
      sendId, text, channelMode: mode, responderBotId: responderId, replyToId,
    };
    if (prior.kind === "none") transcript.push(message);
    // FakeEventSource sends only hello. Lose the HTTP acknowledgement after commit too.
    if (offline) throw new TypeError("lost receipt");
    return json({ ok: true, threadId: group.threadId, message });
  });
  mount(h(StoreProvider, null, h(Composer, props)));
  await flush();
  const words = suggestion ? "Not now" : answer;
  if (suggestion) expect(chipButtons().map(b => b.textContent)).toEqual(STEPS);
  else pickFirst();
  vi.useFakeTimers();
  try {
    if (suggestion) act(() => { chipButtons()[1]!.click(); });
    else send();
    await act(async () => { await vi.advanceTimersByTimeAsync(11 * 60_000); });
  } finally { vi.useRealTimers(); }
  offline = false;
  const attempts = posts();
  expect(attempts.length).toBeGreaterThan(1);
  const { sendId } = attempts[0];
  expect(sendId).toBeTruthy();
  for (const post of attempts) {
    expect(post).toMatchObject({ text: words, sendId, threadId: group.threadId, mode: "chat" });
    expect(post).not.toHaveProperty("responderId");
  }
  expect([textarea().value, textarea().readOnly]).toEqual([words, false]);
  const reload = async () => {
    cleanup();
    vi.resetModules();
    const store = await import("../state/store");
    const fresh = await import("./Composer");
    mount(h(store.StoreProvider, null, h(fresh.Composer, props)));
    await flush();
  };
  const id = draftKey(`group:team:${group.threadId}`, "owner");
  return { attempts, sendId, transcript, reload, id, key: DRAFT_RECORD_PREFIX + id, threadId: group.threadId };
}

it.each(["button", "reload", "edit", "edit back"])("offline room answer after give-up via %s", async path => {
  const { attempts, sendId, reload } = await failedRoomAnswer();
  if (path === "reload") {
    await reload();
    expect([textarea().value, posts().length]).toEqual([answer, attempts.length]);
  }
  if (path.startsWith("edit")) {
    edit("@Nova Later");
    if (path === "edit back") edit(answer);
    act(() => { textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  } else send();
  await flush();
  const sent = posts();
  const retry = sent.at(-1);
  expect([sent.length, retry.text, retry.responderId, retry.sendId === sendId, textarea().value])
    .toEqual([attempts.length + 1, path === "edit" ? "@Nova Later" : answer, undefined, path !== "edit", ""]);
});

it.each(["before edit", "during edit"])("one committed room answer after lost receipt and reload %s", async path => {
  const { attempts, sendId, transcript, reload } = await failedRoomAnswer({ committed: true });
  const expected = [{ text: answer, sendId, responderBotId: undefined }];
  expect(transcript).toMatchObject(expected);
  expect(requests.some(r => r.url.includes("/api/sends/") && r.url.endsWith(sendId))).toBe(true);
  if (path === "during edit") {
    edit("@Nova Later");
    await flush();
  }
  await reload();
  expect([textarea().value, posts().length]).toEqual([path === "during edit" ? "@Nova Later" : answer, attempts.length]);
  if (path === "before edit") edit("@Nova Later");
  edit(answer);
  send();
  await flush();
  const retry = posts().at(-1);
  expect([posts().length, retry.sendId, retry.responderId, retry.text, transcript.length, textarea().value])
    .toEqual([attempts.length + 1, sendId, undefined, answer, 1, ""]);
  await reload();
  expect(transcript).toMatchObject(expected);
  expect([posts().length, textarea().value]).toEqual([attempts.length + 1, ""]);
});

it("sends a failed room message as a Goal without a chat recipient", async () => {
  const { attempts, sendId, transcript } = await failedRoomAnswer();
  act(() => { document.querySelector<HTMLButtonElement>('button[aria-label="Finish together"]')!.click(); });
  send();
  await flush();
  const retry = posts().at(-1);
  expect([posts().length, retry.mode, retry.responderId, retry.sendId === sendId, transcript.length, textarea().value])
    .toEqual([attempts.length + 1, "goal", undefined, false, 1, ""]);
  expect(transcript).toMatchObject([{ text: answer, channelMode: "goal" }]);
});

it("reuses a committed room step after lost receipts and reload", async () => {
  const { attempts, sendId, transcript, reload, key } = await failedRoomAnswer({ committed: true, suggestion: true });
  expect(localStorage.getItem(key)).not.toContain("responderId");
  expect(transcript).toMatchObject([{ text: "Not now", sendId, responderBotId: undefined }]);
  await reload();
  expect([textarea().value, posts().length]).toEqual(["Not now", attempts.length]);
  send();
  await flush();
  expect([posts().length, posts().at(-1).sendId, transcript.length, textarea().value]).toEqual([attempts.length + 1, sendId, 1, ""]);
  expect(posts().at(-1)).not.toHaveProperty("responderId");
});

it("opens a blocked draft without a hidden recipient and rewrites only visible content", async () => {
  const { id, key, sendId, attempts, reload } = await failedRoomAnswer();
  await reload();
  expect([textarea().value, textarea().readOnly, posts()]).toEqual([answer, false, attempts]);
  const { readComposerDraft } = await import("../lib/drafts");
  expect(readComposerDraft(id)).not.toHaveProperty("responderId");
  edit("@Nova Later");
  await flush();
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ text: "@Nova Later", pin: { s: sendId } });
  expect(localStorage.getItem(key)).not.toContain("responderId");
});

it.each(["unchanged", "first picked", "edited back"])("sends a blocked draft by visible name only, %s", async path => {
  const { threadId, attempts, sendId, transcript, reload } = await failedRoomAnswer({ committed: true });
  await reload();
  if (path === "edited back") edit("@Nova Later");
  if (path !== "unchanged") pickFirst();
  await flush();
  send();
  await flush();
  expect(posts().slice(attempts.length)).toMatchObject([{ text: answer, mode: "chat", threadId, sendId }]);
  expect(posts().at(-1)).not.toHaveProperty("responderId");
  expect(transcript).toHaveLength(1);
  expect(textarea().value).toBe("");
});

it.each([true, false])("room picture follows the first picked namesake after a saved edit with images=%s", async images => {
  const { threadId, attempts, sendId, transcript, reload } = await failedRoomAnswer({ images });
  await reload();
  pickFirst();
  await flush();
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  const file = new File(["x"], "picture.png", { type: "image/png" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
  Object.defineProperty(paste, "clipboardData", { value: { items: [], files: [file] } });
  act(() => { textarea().dispatchEvent(paste); });
  await flush();
  send();
  await flush();
  expect(posts().slice(attempts.length)).toMatchObject([{ mode: "chat", threadId }]);
  const retry = posts().at(-1);
  expect([requests.some(r => r.url.includes("/api/attachments")), retry.text.includes("<attached-image "), retry.sendId !== sendId])
    .toEqual([images, images, images]);
  expect(retry.text).toBe(images ? answer + '\n\n<attached-image path="/picture.png" name="picture.png" />' : answer);
  expect(retry).not.toHaveProperty("responderId");
  expect(transcript).toHaveLength(1);
  expect(textarea().value).toBe("");
});
