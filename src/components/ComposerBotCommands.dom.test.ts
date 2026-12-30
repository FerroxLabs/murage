// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// U4 slash-archive (T14 / U-F10): `/delete` typed in a bot's message box acts on that bot; `/archive` never does. The REAL Composer and
// the REAL Sidebar are mounted together (shared store fixture); the only stubs are the store and the network, so an archive
// would be observed as the PATCH the sidebar menu sends and the delete as the typed-name confirm the sidebar menu opens.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { setDraftSubject } from "../lib/drafts";
import { initialState, type Bot, type Group } from "../state/store";
import { answerClock, tagAnswer } from "../state/answer-tag";
import { readFirstRunPhases } from "../lib/first-run";
import { Composer } from "./Composer";
import { Sidebar } from "./Sidebar";

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  api: vi.fn(async (_path: string, _init?: { method?: string; body?: string }): Promise<unknown> => ({})),
}));
vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));
vi.mock("../state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
// H209: the desktop door, so the setup question's alongside answer is posted (the browser door never posts it, PHONE-INTAKE-NOTICE).
vi.mock("@/lib/surface", async (original) => ({ ...(await original<typeof import("@/lib/surface")>()), surface: async () => "desktop" as const }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin", label: "Desktop" } } }),
}));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

const bot = (id: string, name: string, patch: Record<string, unknown> = {}) =>
  ({ id, name, threadId: `th-${id}`, busy: false, messages: [], tasks: [], modelSelection: { instanceId: "inst1" }, ...patch }) as unknown as Bot;
// A draft journal outlives a test, so each test gets its own bot (and thread).
let seq = 0;
const fresh = (name: string, patch: Record<string, unknown> = {}) => bot(`b${++seq}`, name, patch);
const patches = () => fixture.api.mock.calls.filter(([path, init]) => String(path).startsWith("/api/bots/") && init?.method === "PATCH");
const sends = () => fixture.dispatch.mock.calls.map(([a]) => a as { type: string; text?: string }).filter((a) => a.type === "send");
const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;

async function typeAndEnter(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
  press("Enter", textarea());
  await act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
}

let current: Bot;
let restore: () => void;
function start(chat: Bot, others: Bot[] = [bot("other", "Other")]) {
  current = chat;
  setDraftSubject("owner");
  fixture.state = { ...initialState, config: { profile: { subject: "owner" } }, instances: [], bots: [chat, ...others], selectedId: chat.id };
  mount(h("div", null, h(Sidebar, { open: true, onClose: vi.fn() }), h(Composer, { key: chat.threadId, bot: chat })));
}

beforeAll(() => {
  restore = installDOMHarness();
  Element.prototype.scrollIntoView ??= () => {};
  (globalThis as { CSS?: { escape(value: string): string } }).CSS ??= { escape: (value: string) => value };
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  // api() tags every answer with its send time; the sidebar's dispatch reads it back.
  fixture.api.mockImplementation(async (path, init) => {
    const answer = path === `/api/deletion-preview?botId=${current.id}` ? { savedFiles: 0, messages: 0, engines: [] }
      : init?.method === "PATCH" ? { bot: { ...current, hidden: JSON.parse(init.body ?? "{}").hidden === true } } : {};
    tagAnswer(answer, answerClock.now());
    return answer;
  });
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })));
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

// Archive is never reached from the message box (MAIN-RULING n4:12876 on FINDING :12843): the picker matched "/s" (meant for
// /setup) on Archive's description and Enter archived the bot at once. Archive stays in the bot's sidebar menu only.
describe("/delete in a bot's message box; Archive is never a slash command", () => {
  it("WITNESS: /s + Enter in an eligible one-to-one chat never archives the bot", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/s");
    expect(patches()).toEqual([]);
    expect(document.body.textContent).not.toContain("Fixture archived");
  });

  it("WITNESS: /a + Enter (a prefix of the old /archive row) never archives the bot", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/a");
    expect(patches()).toEqual([]);
  });

  it("WITNESS: a typed /archive + Enter never archives the bot; it is an ordinary message", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/archive");
    expect(patches()).toEqual([]);
    expect(sends().map((a) => a.text)).toEqual(["/archive"]);
  });

  it("WITNESS: the picker offers no Archive row in a one-to-one chat", async () => {
    start(fresh("Fixture"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), "/");
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    const rows = [...document.querySelectorAll("[data-composer] [role=option]")].map((row) => row.textContent ?? "");
    expect(rows.some((row) => row.includes("/setup"))).toBe(true);
    expect(rows.some((row) => row.includes("/archive"))).toBe(false);
  });

  it("/delete + Enter opens the typed-name confirm for that bot and deletes nothing until it is typed", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/delete");
    expect(document.body.textContent).toContain("Delete bot");
    expect(sends()).toEqual([]);
    expect(fixture.dispatch.mock.calls.some(([a]) => (a as { type: string }).type === "deleteBot")).toBe(false);
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(b => /^Delete/.test(b.textContent ?? ""))!;
    expect(confirm.disabled).toBe(true);
    const field = document.querySelector<HTMLInputElement>("[role=dialog] input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Fixture");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    expect(fixture.dispatch.mock.calls.filter(([a]) => (a as { type: string }).type === "deleteBot").map(([a]) => (a as { botId: string }).botId)).toEqual([current.id]);
  });

  it("GUARD: more than the bare word is still a message to the bot", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/delete the old report");
    expect(patches()).toEqual([]);
    expect(sends().map((a) => a.text)).toEqual(["/delete the old report"]);
  });
});

// Murage's own rows match on the command id prefix only (MAIN-RULING n4:12894 on QUESTION :12887): "/s" matched /delete on its
// description ("...confirm its name"), and /delete is listed first, so Enter opened the delete confirm instead of the first run.
describe("Murage slash rows match on the id prefix only", () => {
  const rowsFor = async (query: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), query);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    return [...document.querySelectorAll("[data-composer] [role=option]")].map((row) => row.querySelector(".font-medium")?.textContent ?? "");
  };

  it("WITNESS: /s + Enter in a one-to-one chat opens the first run, not the delete confirm", async () => {
    start(fresh("Fixture"));
    const before = readFirstRunPhases().requests;
    await typeAndEnter("/s");
    expect(readFirstRunPhases().requests).toBe(before + 1);
    expect(document.body.textContent).not.toContain("Delete bot");
    expect(sends()).toEqual([]);
  });

  it("WITNESS: /d offers /delete alone and /s offers /setup alone", async () => {
    start(fresh("Fixture"));
    expect(await rowsFor("/d")).toEqual(["/delete"]);
    expect(await rowsFor("/s")).toEqual(["/setup"]);
  });

  it("/d + Enter opens the delete confirm, not the first run, and deletes nothing yet", async () => {
    start(fresh("Fixture"));
    const before = readFirstRunPhases().requests;
    await typeAndEnter("/d");
    expect(document.body.textContent).toContain("Delete bot");
    expect(readFirstRunPhases().requests).toBe(before);
    expect(fixture.dispatch.mock.calls.some(([a]) => (a as { type: string }).type === "deleteBot")).toBe(false);
  });
});

// H209 (MAIN-RULING ANSWERS AND FORGET, q1026-asksettle): every setup question accepts free text from the message box (I7), so while
// one is open a typed /delete is the person's text: it goes out as their message, the open question hears it beside the send, and no
// delete window opens. The picker offers no /delete row while the question waits either.
describe("H209: a typed /delete while a setup question is open", () => {
  const asking = () => fresh("Fixture", { messages: [{ id: "q-open", role: "bot", kind: "options", at: 2,
    card: { title: "What do you mostly want help with?", options: ["Work & projects"], intake: { step: "open", asked: 1 } } }] });
  const intakePosts = () => fixture.api.mock.calls.filter(([path, init]) => String(path).endsWith("/intake") && init?.method === "POST")
    .map(([, init]) => JSON.parse(init?.body ?? "{}") as { messageId?: string; text?: string });

  it("WITNESS: /delete + Enter sends the text, the open question hears it, no delete window", async () => {
    start(asking());
    await typeAndEnter("/delete");
    expect(document.body.textContent).not.toContain("Delete bot");
    expect(sends().map((a) => a.text)).toEqual(["/delete"]);
    expect(intakePosts()).toEqual([{ messageId: "q-open", text: "/delete", alongside: true }]);
  });

  it("WITNESS: the picker offers no /delete row while the question is open, so /d + Enter opens nothing", async () => {
    start(asking());
    await typeAndEnter("/d");
    expect(document.body.textContent).not.toContain("Delete bot");
    expect(sends().map((a) => a.text)).toEqual(["/d"]);
  });

  // the engine's free-text question: not an approval, so the message box stays on screen and the server answers the question with the next message
  it("WITNESS: an open engine question takes /delete + Enter as the answer text, no delete window", async () => {
    start(fresh("Fixture", { messages: [{ id: "q-engine", role: "bot", kind: "options", at: 2,
      card: { title: "Question", subtitle: "Which file?", options: [], requestId: "req-engine-q", tool: "AskUserQuestion",
        questions: [{ question: "Which file?", header: "File", options: [], multiSelect: false }] } }] }));
    await typeAndEnter("/delete");
    expect(document.body.textContent).not.toContain("Delete bot");
    expect(sends().map((a) => a.text)).toEqual(["/delete"]);
  });

  it("GUARD: once the question is answered, /delete opens the delete window again", async () => {
    start(fresh("Fixture", { messages: [{ id: "q-done", role: "bot", kind: "options", at: 2,
      card: { title: "What do you mostly want help with?", options: ["Work & projects"], answered: "Work & projects", intake: { step: "open", asked: 1 } } }] }));
    await typeAndEnter("/delete");
    expect(document.body.textContent).toContain("Delete bot");
    expect(sends()).toEqual([]);
  });
});

// #8143: the phone and the keyboard had no typed way to a new chat.
describe("/new in the message box starts a new chat", () => {
  const dispatched = () => fixture.dispatch.mock.calls.map(([a]) => a as { type: string; botId?: string; groupId?: string }).filter((a) => /^new(?:Group)?Task$/.test(a.type));
  const room = (patch: Record<string, unknown> = {}) => ({ id: `g${++seq}`, name: "Fixture room", threadId: `th-room-${seq}`, messages: [], tasks: [], memberIds: ["other"], bulletin: "", defaultResponder: { kind: "everyone" }, ...patch }) as unknown as Group;
  const startRoom = (group: Group) => {
    setDraftSubject("owner");
    const members = [bot("other", "Other")];
    fixture.state = { ...initialState, config: { profile: { subject: "owner" } }, instances: [], bots: members, groups: [group] };
    mount(h(Composer, { key: group.threadId, group, members }));
  };

  it("asks for this bot's new chat once, empties the box and sends the bot nothing", async () => {
    const chat = fresh("Fixture");
    start(chat);
    await typeAndEnter("/new");
    expect(dispatched()).toEqual([{ type: "newTask", botId: chat.id }]);
    expect(sends()).toEqual([]);
    expect(textarea().value).toBe("");
  });

  it("works with the menu dismissed too", async () => {
    const chat = fresh("Fixture");
    start(chat);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), "/new");
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    press("Escape", textarea());
    press("Enter", textarea());
    await settle();
    expect(dispatched()).toEqual([{ type: "newTask", botId: chat.id }]);
    expect(sends()).toEqual([]);
  });

  it("starts a room's new chat in a room, and is not offered in a direct room", async () => {
    const group = room();
    startRoom(group);
    await typeAndEnter("/new");
    expect(dispatched()).toEqual([{ type: "newGroupTask", groupId: group.id }]);
    cleanup();
    fixture.dispatch.mockReset();
    startRoom(room({ dm: true }));
    await typeAndEnter("/new");
    expect(dispatched()).toEqual([]);
  });

  it("words after it are a message, and an open setup question hears it", async () => {
    start(fresh("Fixture"));
    await typeAndEnter("/new ideas for the shop");
    expect(sends().map((a) => a.text)).toEqual(["/new ideas for the shop"]);
    cleanup();
    fixture.dispatch.mockReset();
    start(fresh("Fixture", { messages: [{ id: "q-open", role: "bot", kind: "options", at: 2,
      card: { title: "What do you mostly want help with?", options: ["Work & projects"], intake: { step: "open", asked: 1 } } }] }));
    await typeAndEnter("/new");
    expect(dispatched()).toEqual([]);
  });

  const typeOnly = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  };
  const rows = () => [...document.querySelectorAll("[data-command-index]")].map((row) => row.textContent ?? "");
  const withSkill = (enabled = true) => fixture.api.mockImplementation(async (path: string) =>
    /^\/api\/bots\/[^/]+\/skills$/.test(path) ? { skills: [{ name: "new", description: "Writes the weekly news", enabled }] } : {});

  it("its row says that it starts a new chat", async () => {
    start(fresh("Fixture"));
    await typeOnly("/new");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("/new");
    expect(rows()[0]).toContain("Start a new chat here");
  });

  it("a bot's own skill named new keeps its command: picked, then sent, it runs the skill", async () => {
    withSkill();
    start(fresh("Fixture"));
    await typeOnly("/new");
    expect(rows(), "one row, and it says what it does").toHaveLength(1);
    expect(rows()[0]).toContain("Writes the weekly news");
    press("Enter", textarea());
    await settle();
    expect(textarea().value).toBe("/new ");
    press("Enter", textarea());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(dispatched()).toEqual([]);
    expect(sends().map((a) => a.text?.trim())).toEqual(["/new"]);
  });

  it("that skill's command also runs with the menu dismissed", async () => {
    withSkill();
    start(fresh("Fixture"));
    await typeOnly("/new");
    press("Escape", textarea());
    press("Enter", textarea());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(dispatched()).toEqual([]);
    expect(sends().map((a) => a.text)).toEqual(["/new"]);
  });

  it("a skill named new that is switched off leaves /new to the new chat", async () => {
    withSkill(false);
    const chat = fresh("Fixture");
    start(chat);
    await typeAndEnter("/new");
    expect(dispatched()).toEqual([{ type: "newTask", botId: chat.id }]);
    expect(sends()).toEqual([]);
  });
});
