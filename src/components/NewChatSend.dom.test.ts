// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventSource } from "undici";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { cleanup, frame, installDOMHarness, mount, press } from "../testing/dom-harness";
import { deferred } from "../testing/account-drafts";
import { setDesktopSurfaceSecretForTest } from "@/lib/live-events";
import { useConnectivity } from "@/lib/connectivity";
import { StoreProvider, useStore, type Action } from "@/state/store";
import { OfflineBand } from "./shell/OfflineBand";
import { Composer } from "./Composer";
import { Sidebar } from "./Sidebar";

const transport = fetch;
let server: VerificationServer, headers: Record<string, string>, restore: () => void;
let db: DatabaseSync;

beforeAll(async () => {
  restore = installDOMHarness();
  Element.prototype.scrollIntoView ??= () => {};
  server = await launchVerificationServer(process.env);
  const { secret } = await (await transport(server.info.url + "/api/desktop-secret")).json();
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  setDesktopSurfaceSecretForTest(secret);
  db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
afterAll(async () => { db?.close(); restore?.(); await server?.close(); });

async function post(path: string, body: object = {}) {
  const response = await transport(server.info.url + path, { method: "POST", headers, body: JSON.stringify(body) });
  if (!response.ok) throw Error(path + " " + response.status);
  return response.json();
}
const stored = (text: string) => db.prepare("SELECT thread_id FROM messages WHERE role='user' AND text=?").all(text).map(row => row.thread_id);
const box = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check() && Date.now() < end) await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
  expect(check()).toBe(true);
}
function type(words: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function send(phone: boolean) {
  if (phone) act(() => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click());
  else press("Enter", box());
}

// Let the server commit, then control when each HTTP answer reaches the store, independently of live delivery.
async function open(kind: "direct" | "phone" | "room" | "project" | "sidebar", live = false) {
  const { bot } = await post("/api/bots", { name: "Notes " + kind });
  const group = kind === "project" ? (await post("/api/projects", {
    clientId: crypto.randomUUID(), purpose: "Map the coast", mode: "chat", members: [bot.id], leadBotId: bot.id,
  })).group : kind === "room" ? (await post("/api/groups", {
    name: "Charts", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
  })).group : undefined;
  const target = kind === "sidebar" ? (await post("/api/bots/" + bot.id + "/tasks")).bot : group ?? bot;
  const path = "/api/" + (group ? "groups/" : "bots/") + target.id;
  const create = deferred<void>(), run = deferred<void>(), earlier = deferred<void>();
  let created = "", ran = false, rejectCreate = false, switching = false;
  const attempts: Array<{ text: string; threadId: string; sendId: string }> = [];
  let dropReply = "";
  let connected = false, read = false;
  const requests: string[] = [];
  const asked: Array<{ cwd?: string }> = [];
  const fresh = deferred<void>();
  vi.stubGlobal("EventSource", live ? class extends EventSource {
    constructor(url: string) {
      super(new URL(url, server.info.url).href);
      this.addEventListener("open", () => { connected = true; });
    }
  } : class { close() {} });
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: kind === "phone" && /max-width|pointer: coarse/.test(media), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), server.info.url);
    if (url.pathname === path + "/read" && switching) read = true;
    const making = init?.method === "POST" && url.pathname === path + "/tasks";
    if (making) asked.push(JSON.parse(String(init!.body)));
    if (making && !navigator.onLine) throw new TypeError("Failed to fetch");
    if (making && rejectCreate) {
      await create.promise;
      return Response.json({ error: "Could not open a new chat." }, { status: 409 });
    }
    const message = init?.method === "POST" && url.pathname.endsWith("/messages") && JSON.parse(String(init.body));
    if (message) attempts.push(message);
    const answer = await transport(url, init);
    if (url.pathname === path + "/tasks/" + target.threadId && init?.method === "POST") {
      switching = answer.ok;
      await earlier.promise;
    }
    if (making) {
      created = (await answer.clone().json()).task.threadId;
      requests.push(created);
      await (requests.length === 1 ? create : fresh).promise;
    }
    if (url.pathname.endsWith("/run")) {
      ran = answer.ok;
      await run.promise;
    }
    if (message && message.text === dropReply && answer.ok) {
      dropReply = "";
      throw new TypeError("Connection lost");
    }
    return answer;
  });
  let dispatch!: (action: Action) => void, current: string | undefined, owner: string | undefined;
  const terminalReply = deferred<void>();
  let error: string | null | undefined, messages: (string | undefined)[] = [], loaded = false, opening = false;
  function Window() {
    const store = useStore();
    dispatch = store.dispatch;
    owner = store.state.config?.profile?.subject;
    const shown = store.state.groups.find(entry => entry.id === target.id);
    const direct = store.state.bots.find(entry => entry.id === target.id);
    current = (shown ?? direct)?.threadId;
    const rows = (shown ?? direct)?.messages ?? [];
    messages = rows.map(row => row.text);
    const finished = current === target.threadId && rows.some(row => row.role === "bot" && row.kind === "text" && row.turnTerminal);
    useEffect(() => { if (finished) terminalReply.resolve(); }, [finished]);
    loaded = !store.state.rosterPending && !(shown ?? direct)?.messagesUnloaded && !(shown ?? direct)?.firstPageEvents;
    error = store.state.error;
    opening = !!store.state.openingChats?.length;
    return h("main", null, h(OfflineBand, { connectivity: useConnectivity(), desktop: kind !== "phone" }),
      kind === "sidebar" && h(Sidebar, { open: true, onClose: () => {} }),
      shown ? h(Composer, { key: current, group: shown, members: store.state.bots.filter(b => shown.memberIds.includes(b.id)) })
        : direct && h(Composer, { key: current, bot: direct }));
  }
  mount(h(StoreProvider, null, h(Window)));
  const pick = (action: Action) => act(() => dispatch(action));
  await until(() => !!owner && !!box() && !box().readOnly);
  pick({ type: "select", id: target.id });
  if (live) await until(() => connected && loaded);
  expect(current).toBe(target.threadId);
  return {
    bot, path, target, pick, attempts, create, run, earlier, switching: () => switching,
    messages: () => messages, terminalReply: terminalReply.promise, asked, error: () => error ?? null, opening: () => opening, read: () => read, requests, fresh,
    current: () => current, created: () => created, ran: () => ran,
    loseReply(text: string) { dropReply = text; },
    start(fail = false) {
      rejectCreate = fail;
      pick(group ? { type: "newGroupTask", groupId: group.id } : { type: "newTask", botId: bot.id });
    },
  };
}

it.each(["direct", "phone", "room", "project"] as const)("%s keeps New chat separate while the create answer is late", async kind => {
  const page = await open(kind);
  const words = "New tide table " + kind;
  if (kind === "direct") {
    const { routine } = await post("/api/routines", { name: "Morning", prompt: "Check the weather", botId: page.bot.id,
      schedule: { type: "once", at: Date.now() + 3_600_000 } });
    const { bot } = await post("/api/bots", { name: "Calendar" });
    page.loseReply("Earlier note");
    page.pick({ type: "send", botId: bot.id, threadId: bot.threadId, text: "Earlier note" });
    await until(() => !!document.querySelector("[data-slow-band]"));
    page.pick({ type: "runRoutine", routineId: routine.id });
  }
  page.start();
  try {
    await until(() => !!page.created() && (kind !== "direct" || page.ran()));
    expect(page.current()).toBe(page.target.threadId);
    if (kind === "direct") expect(document.querySelector("[data-slow-band]")).toBeTruthy();
    if (!box().disabled && !box().readOnly) {
      type(words);
      send(kind === "phone");
      await until(() => stored(words).length > 0);
    }
    const destination = (id: unknown) => id === page.target.threadId ? "previous" : id;
    expect({ stored: stored(words).map(destination), posted: page.attempts.filter(a => a.text === words).map(a => destination(a.threadId)) })
      .toEqual({ stored: [], posted: [] });
    expect(document.body.textContent).toContain("Opening a new chat");
  } finally { page.create.resolve(); page.run.resolve(); }
  await until(() => page.current() === page.created() && !box().disabled && !box().readOnly);
  type(words);
  send(kind === "phone");
  await until(() => stored(words).length > 0 && box().value === "");
  expect(stored(words)).toEqual([page.created()]);
  expect(page.attempts.filter(a => a.text === words).map(a => a.threadId)).toEqual([page.created()]);
});

it("a failed New chat leaves the original draft editable in its own box", async () => {
  const page = await open("direct");
  type("Unfinished notes");
  page.start(true);
  const held = box().disabled || box().readOnly;
  press("Enter", box());
  page.create.resolve();
  await until(() => !box().disabled && !box().readOnly && (held || page.attempts.length > 0));
  expect([held, page.current(), box().value, page.attempts]).toEqual([true, page.bot.threadId, "Unfinished notes", []]);
});

it("a late answer for the earlier chat cannot take back a new draft", async () => {
  const page = await open("direct");
  page.pick({ type: "switchTask", botId: page.bot.id, threadId: page.bot.threadId });
  await until(page.switching);
  page.start();
  page.create.resolve();
  await until(() => !!page.created() && page.current() === page.created());
  type("Coast survey");
  await act(async () => { page.earlier.resolve(); });
  send(false);
  await until(() => stored("Coast survey").length === 1);
  expect([page.current(), ...stored("Coast survey")]).toEqual([page.created(), page.created()]);
});

it("a lost receipt and a second window changing chats keep a held send on the pressed thread exactly once", async () => {
  const page = await open("direct");
  const words = "Harbour forecast";
  page.loseReply(words);
  type(words);
  send(false);
  await until(() => !!document.querySelector("[data-slow-band]") && stored(words).length === 1);
  expect(box().readOnly).toBe(true);
  await post(page.path + "/tasks");
  page.start();
  page.create.resolve();
  await until(() => !!page.created() && page.current() === page.created());
  await until(() => page.attempts.length >= 2 && !document.querySelector("[data-slow-band]"));
  expect(page.attempts.map(a => [a.threadId, a.sendId])).toEqual(Array(2).fill([page.bot.threadId, page.attempts[0]!.sendId]));
  expect(stored(words)).toEqual([page.bot.threadId]);
  expect(box().value).toBe("");
});

async function sidebarNew(botId: string) {
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="New or share"]')!.click());
  const menu = () => [...document.querySelectorAll<HTMLButtonElement>('#sidebar-create-options [role="menuitem"]')].find(item =>
    document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent === "New chat");
  await until(() => !!menu());
  act(() => menu()!.click());
  await until(() => !!document.getElementById("new-chat-" + botId));
  act(() => document.getElementById("new-chat-" + botId)!.click());
}

it("sidebar New chat cannot reuse a chat filled by a second window before its update arrives", async () => {
  const page = await open("sidebar");
  const words = "Fresh chart";
  await post(page.path + "/messages", { text: "Earlier chart", threadId: page.target.threadId });
  await until(() => stored("Earlier chart").length === 1);
  await sidebarNew(page.bot.id);
  page.create.resolve();
  await until(() => !box().disabled && !box().readOnly);
  type(words);
  send(false);
  await until(() => stored(words).length === 1);
  expect(stored(words)).not.toEqual(stored("Earlier chart"));
  expect(stored(words)).toEqual([page.created()]);
});

it("sidebar New chat keeps an unsent draft in the previous empty transcript", async () => {
  const page = await open("sidebar");
  type("Draft chart");
  await sidebarNew(page.bot.id);
  page.create.resolve();
  await until(() => !box().disabled && !box().readOnly);
  expect([page.current() === page.target.threadId, box().value]).toEqual([false, ""]);
  page.earlier.resolve();
  page.pick({ type: "switchTask", botId: page.bot.id, threadId: page.target.threadId });
  await until(() => page.current() === page.target.threadId);
  expect(box().value).toBe("Draft chart");
});

it("sidebar New chat reuses a genuinely empty conversation", async () => {
  const page = await open("sidebar", true);
  await sidebarNew(page.bot.id);
  page.create.resolve();
  await until(() => !box().disabled && !box().readOnly);
  type("First chart");
  send(false);
  await until(() => stored("First chart").length === 1);
  expect(stored("First chart")).toEqual([page.target.threadId]);
});

it("a late empty switch page keeps a newer live message in the same direct chat", async () => {
  const page = await open("direct", true);
  page.pick({ type: "switchTask", botId: page.bot.id, threadId: page.target.threadId });
  await until(page.switching);
  const text = "Coastal report";
  await post(page.path + "/messages", { text, threadId: page.target.threadId });
  await until(() => page.messages().includes(text));
  page.earlier.resolve();
  await until(page.read);
  expect(page.messages().filter(row => row === text)).toEqual([text]);
});

it("sidebar New chat opens an empty chat at once and keeps showing another window's message", async () => {
  const page = await open("sidebar", true);
  const first = page.target.threadId;
  await sidebarNew(page.bot.id);
  await frame();
  expect([page.asked, page.opening(), box().disabled]).toEqual([[], false, false]);
  const text = "Other window report";
  await post(page.path + "/messages", { text, threadId: first });
  await until(() => page.messages().includes(text));
  expect(page.messages().filter(row => row === text)).toEqual([text]);
  await page.terminalReply;
  const words = "Joined survey";
  type(words);
  send(false);
  await until(() => stored(words).length > 0);
  expect([page.current(), page.asked, stored(words)]).toEqual([first, [], [first]]);
  // The chat holds something now, so the next New chat is a new one.
  await sidebarNew(page.bot.id);
  page.create.resolve();
  await until(() => page.requests.length === 1 && page.current() === page.requests[0]);
  expect(page.current()).not.toBe(first);
});

it.each(["room", "project"] as const)("%s keeps a live message ahead of the empty create answer", async kind => {
  const page = await open(kind, true);
  page.start();
  const text = "Other window " + kind;
  try {
    await until(() => !!page.created() && page.current() === page.created());
    expect(page.created()).not.toBe(page.target.threadId);
    await post(page.path + "/messages", { text, threadId: page.created() });
    await until(() => page.messages().includes(text));
  } finally { page.create.resolve(); }
  await until(() => !page.opening());
  expect(page.messages().filter(row => row === text)).toEqual([text]);
  expect(page.requests).toEqual([page.current()]);
  expect(stored(text)).toEqual([page.current()]);
});

it.each(["sidebar", "failed", "room", "reused"] as const)("%s puts the caret in the box after New chat", async kind => {
  const page = await open(kind === "failed" ? "direct" : kind === "reused" ? "sidebar" : kind, kind === "room" || kind === "reused");
  await frame();
  box().blur();
  if (kind === "sidebar" || kind === "reused") await sidebarNew(page.bot.id);
  else page.start(kind === "failed");
  if (kind === "room") await until(() => !!page.created() && page.current() === page.created());
  await frame();
  page.create.resolve();
  await until(() => !page.opening());
  await frame();
  expect(document.activeElement === box()).toBe(true);
});

it("another old chat of the same bot stays usable during New chat", async () => {
  const page = await open("sidebar");
  page.start();
  try {
    await until(() => !!page.created());
    expect(box().disabled).toBe(true);
    page.pick({ type: "switchTask", botId: page.bot.id, threadId: page.bot.threadId });
    await until(() => page.current() === page.bot.threadId);
    expect(box().disabled).toBe(false);
    type("Another old chart");
    send(false);
    await until(() => stored("Another old chart").length > 0);
    expect(stored("Another old chart")).toEqual([page.bot.threadId]);
  } finally { page.create.resolve(); }
  await until(() => !page.opening());
  expect(page.current()).toBe(page.bot.threadId);
});

// The first New chat is still opening when the owner goes to another chat of the same bot and asks for one there.
it.each(["sidebar", "folder", "room"] as const)("New chat pressed in a second chat during the first one pauses that chat too (%s)", async kind => {
  const page = await open(kind === "folder" ? "sidebar" : kind);
  const second: string = (await post(page.path + "/tasks")).task.threadId;
  if (kind === "sidebar") await sidebarNew(page.bot.id);
  else page.start();
  const words = "Separate chart " + kind;
  try {
    await until(() => page.requests.length === 1);
    page.earlier.resolve();
    page.pick(kind === "room" ? { type: "switchGroupTask", groupId: page.target.id, threadId: second }
      : { type: "switchTask", botId: page.bot.id, threadId: second });
    await until(() => page.current() === second);
    expect(box().disabled).toBe(false);
    if (kind === "folder") page.pick({ type: "newTask", botId: page.bot.id, cwd: server.info.dataDir });
    else { type("/new"); send(false); }
    await frame();
    if (!box().disabled) {
      type(words);
      send(false);
      await until(() => stored(words).length > 0);
    }
    expect(stored(words).map(id => id === second ? "second" : id)).toEqual([]);
    expect(document.body.textContent).toContain("Opening a new chat");
    await until(() => page.requests.length === 2);
    if (kind === "folder") expect(page.asked[1]!.cwd).toBe(server.info.dataDir);
  } finally { page.create.resolve(); page.fresh.resolve(); }
  await until(() => page.current() === page.requests[1] && !box().disabled);
  type(words);
  send(false);
  await until(() => stored(words).length > 0);
  expect(stored(words)).toEqual([page.requests[1]]);
  expect([page.target.threadId, second]).not.toContain(page.requests[1]);
});

it("sidebar New chat opens an empty chat offline without an error", async () => {
  const page = await open("sidebar");
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await sidebarNew(page.bot.id);
  await frame();
  await until(() => !page.opening());
  expect([page.asked, page.error(), page.current(), box().disabled]).toEqual([[], null, page.target.threadId, false]);
});

// Leaving the chat gave the first New chat up: its answer no longer takes the screen. Pressing it again here asks anew.
it.each(["sidebar", "room"] as const)("New chat pressed again after leaving and coming back still opens a new chat (%s)", async kind => {
  const page = await open(kind);
  const first = page.target.threadId, second: string = (await post(page.path + "/tasks"))[kind === "room" ? "group" : "bot"].threadId;
  const go = async (threadId: string) => {
    page.pick(kind === "room" ? { type: "switchGroupTask", groupId: page.target.id, threadId } : { type: "switchTask", botId: page.bot.id, threadId });
    await until(() => page.current() === threadId);
  };
  const words = "Returned chart " + kind;
  page.earlier.resolve();
  page.start();
  try {
    await until(() => page.requests.length === 1);
    await go(second);
    await go(first);
    page.start();
    page.start();
    expect(box().disabled).toBe(true);
  } finally { page.create.resolve(); page.fresh.resolve(); }
  await until(() => !page.opening());
  type(words);
  send(false);
  await until(() => stored(words).length > 0);
  expect(stored(words).map(id => id === first ? "first" : id)).toEqual([page.requests[1]]);
  expect(page.requests).toHaveLength(2);
});
