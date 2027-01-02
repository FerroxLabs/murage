// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { act, createElement as h, useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createProxyHandler } from "../../companion/src/proxy.ts";
import { openSse } from "../../server/testing/sse.ts";
import { launchForgetSiblingRoom } from "../../test/forget-sibling/room.ts";
import { setDesktopSurfaceSecretForTest } from "../lib/live-events";
import { resetPhoneClientForTest } from "../lib/phone-client";
import { StoreProvider, useStore } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));

const notice = "Bots no longer see this reply: you chose to forget it.";
const transport = globalThis.fetch;
const replies = ["The kettle is copper.", "Your florist is Marigold.", "The sky is clear.", "It is a fine morning."];
const count = () => document.body.textContent!.split(notice).length - 1;
async function settle(done: () => boolean) {
  for (const end = Date.now() + 5000; !done() && Date.now() < end;)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
}

function Page({ id }: { id: string }) {
  const { state, dispatch } = useStore();
  const group = state.groups.find(row => row.id === id);
  const bot = state.bots.find(row => row.id === id);
  useEffect(() => { if (group || bot) dispatch({ type: "select", id }); }, [Boolean(group || bot)]);
  useEffect(() => {
    const current = group ?? bot;
    if (state.connected && current && !current.messagesUnloaded) document.body.dataset.chat = current.threadId;
    return () => { delete document.body.dataset.chat; };
  }, [state.connected, group, bot]);
  if (group && !group.messagesUnloaded) return h(GroupView, { group });
  return bot && !bot.messagesUnloaded ? h(ChatView, { bot }) : null;
}

// jsdom has no EventSource. Deliver the server's actual stream to the page.
class Events {
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  abort = new AbortController();
  constructor(url: string) { void this.read(url); }
  async read(url: string) {
    try {
      const response = await fetch(url, { signal: this.abort.signal });
      this.onopen?.();
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(bytes, { stream: true });
        for (let end; (end = buffer.indexOf("\n\n")) >= 0;) {
          const lines = buffer.slice(0, end).split("\n");
          buffer = buffer.slice(end + 2);
          const data = lines.find(line => line.startsWith("data: "))?.slice(6);
          if (data) this.onmessage?.({ data, lastEventId: lines.find(line => line.startsWith("id: "))?.slice(4) ?? "" });
        }
      }
    } catch (error) { if (!this.abort.signal.aborted) throw error; }
  }
  close() { this.abort.abort(); }
}

afterEach(() => {
  cleanup();
  setDesktopSurfaceSecretForTest("");
  vi.unstubAllGlobals();
  resetPhoneClientForTest();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  localStorage.clear();
});

it.each([
  ["private", "desktop", "warm"], ["room", "phone", "warm"],
  ["private", "phone", "restart"], ["room", "desktop", "restart"],
  ["private", "phone", "switch after restart"], ["room", "desktop", "switch after restart"],
])("Forget annotates only withheld %s replies on %s (%s engine)", async (kind, device, session) => {
  const world = await launchForgetSiblingRoom({ FAKE_LATE_PLAIN_SESSION: "1" });
  const restore = installDOMHarness();
  const phone = createServer(createProxyHandler({
    harnessPort: Number(new URL(world.fixture.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN),
    redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
    authenticate: given => given === "own" ? { id: "own-phone", cloudDesktopAccess: true } : null,
  } as Parameters<typeof createProxyHandler>[0]));
  try {
    await new Promise<void>(resolve => phone.listen(0, "127.0.0.1", resolve));
    const { bot, room } = await world.newRoom("Garden");
    const chat = kind === "room" ? room : bot;
    const say = kind === "room" ? world.say : world.sayDirect;
    world.plan({ reply: replies[0] });
    await say(chat, "What is the kettle made of?");
    const memory = (body: unknown) => world.api("POST", "/api/memory/action", body);
    const kept = await memory({ action: "remember", text: "My florist is called Marigold.", origin: { provider: "other" }, actionId: "lam-garden-example" });
    expect(kept.status).toBe(200);
    const record = kept.body.record.id;
    expect((await memory({ action: "bind", scopeId: kept.body.record.scopeId, subjectType: kind === "room" ? "room" : "bot", subjectId: chat.id })).status).toBe(200);
    world.plan({ reply: replies[1], query: "florist", handles: [{ id: record, version: 1 }] });
    await say(chat, "Who is my florist?");
    const path = `/api/threads/${chat.threadId}/messages?view=switch&limit=50`;
    const rows = async () => (await world.api("GET", path)).body.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && replies.includes(m.text));
    const citing = (await rows()).at(-1);
    expect(world.store(db => db.prepare("SELECT 1 FROM memory_disclosures WHERE thread_id=? AND state='delivered' AND record_versions LIKE ? AND output_message_ids LIKE ?").get(chat.threadId, `%${record}%`, `%${citing.id}%`))).toBeDefined();
    for (const reply of replies.slice(2)) {
      world.plan({ reply });
      const turns = await say(chat, "How is the weather?");
      expect(turns.some(t => t.resumeCursor !== null && !t.sessionReset), "ordinary turn continues the engine session").toBe(true);
    }
    const before = await rows();
    expect(before.map((m: any) => m.text)).toEqual(replies);
    const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await transport(world.fixture.info.url + "/api/desktop-secret")).json() as any).secret };
    const paired = device === "phone";
    const base = paired ? `http://127.0.0.1:${(phone.address() as AddressInfo).port}` : world.fixture.info.url;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("/")
      ? transport(base + input, { ...init, headers: { ...init?.headers, ...(paired ? { authorization: "Bearer own" } : desktop) } }) : transport(input, init));
    vi.stubGlobal("EventSource", Events);
    resetPhoneClientForTest();
    if (paired) vi.stubGlobal("screen", { width: 390, height: 844 });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: paired && query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    HTMLElement.prototype.scrollTo = () => {};
    HTMLElement.prototype.scrollIntoView = () => {};
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    mount(h(StoreProvider, null, h(Page, { id: chat.id })));
    const intact = () => replies.every(reply => document.body.textContent!.includes(reply));
    await settle(intact);
    expect(intact()).toBe(true);
    expect(count()).toBe(0);
    await act(() => world.forgetRecord(record));
    await settle(() => count() === 3);
    expect.soft(count(), "live notice").toBe(3);
    expect(intact()).toBe(true);
    const check = (messages: any[], stage: string) => {
      expect(messages.map(m => [m.id, m.text])).toEqual(before.map((m: any) => [m.id, m.text]));
      expect.soft(messages.map(m => m.withheldFromBots), stage).toEqual([undefined, "forgotten", "forgotten", "forgotten"]);
    };
    check(await rows(), "reopened");
    const page = await (await fetch(path)).json() as { messages: any[] };
    check(page.messages.filter(m => m.role === "bot" && replies.includes(m.text)), "on this device");
    const markers = `/api/threads/${chat.threadId}/messages?view=forgotten&id=${before[1].id}`;
    const unproved = await transport(world.fixture.info.url + markers);
    expect((await unproved.json() as any).forgotten).toBeUndefined();
    cleanup();
    if (session !== "warm") {
      await world.restart();
      check(await rows(), "restarted");
    }
    if (session === "switch after restart") {
      desktop["x-murage-surface-secret"] = (await (await transport(world.fixture.info.url + "/api/desktop-secret")).json() as any).secret;
      const key = kind === "room" ? "group" : "bot";
      const tasks = `/api/${key}s/${chat.id}/tasks`;
      const stream = await openSse(world.fixture.info.url + "/api/events", desktop);
      const otherReader = await openSse(world.fixture.info.url + "/api/events", { "x-murage-paired-profile": process.env.MURAGE_TEST_DOOR_TOKEN! });
      try {
        const { cursor } = await stream.until(frame => frame.kind === "hello");
        const other = (await world.api("POST", tasks, { title: "Other" })).body.task.threadId;
        const isPage = (frame: any) => frame.kind === key && Array.isArray(frame[key].messages);
        expect((await stream.until(frame => isPage(frame) && frame[key].threadId === other))[key].messages).toEqual([]);
        mount(h(StoreProvider, null, h(Page, { id: chat.id })));
        await settle(() => document.body.dataset.chat === other);
        expect(document.body.dataset.chat).toBe(other);
        // A separate window changes tasks. This window gets only the stream, and has never seen the stamp.
        const change = async (method: string, id: string, body?: unknown) => {
          stream.frames.length = 0;
          await act(async () => { expect((await world.api(method, tasks + "/" + id, body)).status).toBe(200); });
          const frame = await stream.until(frame => isPage(frame) && frame[key].threadId === chat.threadId);
          check(frame[key].messages.filter((row: any) => replies.includes(row.text)), "live page " + method);
        };
        await change("POST", chat.threadId, {});
        const shared = await otherReader.until(frame => isPage(frame) && frame[key].threadId === chat.threadId);
        expect(shared[key].messages.filter((row: any) => replies.includes(row.text)).map((row: any) => row.id)).toEqual(before.map((row: any) => row.id));
        expect(shared[key].messages.filter((row: any) => row.withheldFromBots === "forgotten")).toEqual([]);
        const replay = await openSse(world.fixture.info.url + "/api/events?cards=beside&since=" + encodeURIComponent(cursor), desktop);
        try {
          expect((await replay.until(frame => frame.kind === "hello")).resumed).toBe(true);
          const frame = await replay.until(frame => isPage(frame) && frame[key].threadId === chat.threadId);
          check(frame[key].messages.filter((row: any) => replies.includes(row.text)), "replayed page");
        } finally { replay.close(); }
        if (key === "bot") {
          await change("PATCH", chat.threadId, { title: "Garden" });
          const { teams } = (await world.api("GET", "/api/team-library/catalog")).body;
          const { slug, profileReviewHash } = teams.find((row: any) => row.slug === "researcher");
          stream.frames.length = 0;
          await act(async () => { expect((await world.api("POST", `/api/bots/${chat.id}/assistant-profile`, { slug, rename: false, profileReviewHash })).status).toBe(200); });
          const applied = await stream.until(frame => isPage(frame) && frame[key].threadId === chat.threadId);
          check(applied[key].messages.filter((row: any) => replies.includes(row.text)), "live profile");
          await act(async () => { expect((await world.api("POST", tasks + "/" + other, {})).status).toBe(200); });
          await change("DELETE", other);
        }
        await settle(() => intact() && count() === 3);
        expect.soft([intact(), count()], "second owner window").toEqual([true, 3]);
        await act(async () => {
          expect((await world.api("POST", `/api/threads/${chat.threadId}/messages/${citing.id}/reactions`, { emoji: "+1" })).status).toBe(200);
          const patch = await stream.until(frame => frame.kind === "message.patch" && frame.message?.id === citing.id && frame.message.reactions?.length);
          expect.soft([patch.message.text, patch.message.withheldFromBots], "live reaction").toEqual([replies[1], "forgotten"]);
        });
        expect.soft([intact(), count()], "after a reaction").toEqual([true, 3]);
      } finally { stream.close(); otherReader.close(); cleanup(); }
    }
    world.plan({ reply: "A new answer." });
    const next = await say(chat, "What should we discuss next?");
    expect(next.length).toBeGreaterThan(0);
    for (const turn of next) {
      const prompt = JSON.stringify(turn.parts);
      expect.soft(turn.resumeCursor === null || turn.sessionReset, "no stale engine session").toBe(true);
      expect.soft(replies.map(text => prompt.includes(text)), "only the unmarked reply reaches the engine").toEqual([true, false, false, false]);
    }
    const updated = (await world.api("GET", path)).body.messages;
    expect(updated.find((m: any) => m.text === "A new answer.")).toMatchObject({ role: "bot" });
    expect(updated.find((m: any) => m.text === "A new answer.").withheldFromBots).toBeUndefined();
    if (session === "warm") {
      await world.restart();
      check(await rows(), "restarted");
    }
  } finally { cleanup(); restore(); phone.closeAllConnections(); phone.close(); await world.close(); }
}, 120_000);

it("phrase Forget marks matching replies without treating neighbouring replies as matches", async () => {
  const world = await launchForgetSiblingRoom({ FAKE_LATE_PLAIN_SESSION: "1" }, 'process.env.MURAGE_MEMCORE="1";');
  try {
    const { bot, room } = await world.newRoom("Garden");
    for (const chat of [bot, room]) {
      const say = chat === bot ? world.sayDirect : world.say;
      world.plan({ reply: replies[1] });
      await say(chat, "Who is my florist?");
      world.plan({ reply: replies[2] });
      const turns = await say(chat, "How is the weather?");
      expect(turns.some(t => t.resumeCursor !== null && !t.sessionReset), "ordinary turn continues the engine session").toBe(true);
    }
    const result = await world.api("POST", "/api/memory/action", { action: "notes-forget", phrase: "Marigold", idempotencyKey: `${Date.now()}-flower` });
    expect(result.status).toBe(200);
    for (const chat of [bot, room]) {
      const { threadId } = chat;
      const { body } = await world.api("GET", `/api/threads/${threadId}/messages?limit=50`);
      const rows = body.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && replies.includes(m.text));
      expect.soft(rows.map((m: any) => [m.text, m.withheldFromBots])).toEqual([[replies[1], "forgotten"], [replies[2], undefined]]);
      const next = await (chat === bot ? world.sayDirect : world.say)(chat, "What should we discuss next?");
      expect(next.length).toBeGreaterThan(0);
      for (const turn of next) {
        expect(turn.resumeCursor === null || turn.sessionReset).toBe(true);
        const prompt = JSON.stringify(turn.parts);
        expect(prompt).not.toContain(replies[1]);
        expect(prompt).toContain(replies[2]);
      }
    }
  } finally { await world.close(); }
}, 120_000);
