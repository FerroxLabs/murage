// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { api, initialState, reducer, type AppState, type Bot, type Group, type Message } from "../state/store";
import { redactSecretsInText } from "../../server/redact";
import type { Message as StoredMessage } from "../../server/store";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { SearchResults } from "./SearchResults";
import { searchRowRendered } from "../../server/search-rendered";
import { chatsGenHello, chatsGenUnproven } from "../lib/chats-gen";
import { sidebarBotPreview, sidebarGroupPreview } from "./Sidebar";
import { timelineEvents } from "../lib/taskTimeline";
import { loadKnownModels } from "../../shared/catalog-model-label";
import { FOLDER_TRUST_STORED_NO_NAME, folderTrustChosenName, folderTrustDisplayName, folderTrustLateName, folderTrustLevelHeldName, folderTrustPassedName, folderTrustProcessName, folderTrustWithheldName } from "../../shared/folder-trust";
import { setLocale } from "../lib/i18n";
import { sidebarLineOf } from "../../shared/sidebar-line";

const fixture = vi.hoisted(() => ({
  state: {} as AppState, dispatch: vi.fn(),
  api: vi.fn(async (_path: string, _init?: RequestInit) => ({ connections: [], outcomes: [], items: [] })),
}));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null, GroupCallButton: () => null }));
let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); });
beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const botWith = (text: string): Bot => ({
  id: "reading-bot", name: "Fixture", threadId: "reading-thread", color: "blue",
  title: "Fixture", description: "", notifications: false, unread: false, activity: "idle", busy: false, tasks: [],
  modelSelection: { instanceId: "fixture", model: "fixture" },
  messages: [{ id: "answer", at: 1, role: "bot", kind: "text", text }],
});

it("hides only the process folder notice across two turns in a picked folder, including timelines and previews", async () => {
  const bot = botWith("An answer");
  bot.cwd = "/fixture";
  const names = [
    folderTrustWithheldName(["AGENTS.md"]), folderTrustLevelHeldName(["AGENTS.md"]),
    folderTrustLateName(["AGENTS.md"]), folderTrustChosenName(["AGENTS.md"]),
    folderTrustPassedName("/fixture"), FOLDER_TRUST_STORED_NO_NAME, folderTrustProcessName(),
  ];
  const notices = names.map((name, i): Message => ({
    id: `notice-${i}`, at: 2 + i, role: "bot", kind: "activity", tool: { name, ok: true },
    from: { botId: bot.id, name: bot.name, color: bot.color },
  }));
  const firstProcess = notices.at(-1)!;
  const secondProcess = { ...firstProcess, id: "second-process", at: firstProcess.at + 2, turnId: "second-turn" };
  const rows: Message[] = [
    { id: "first-request", at: 1, role: "user", kind: "text", text: "Read the folder", turnId: "first-turn" },
    ...notices.map(notice => ({ ...notice, turnId: "first-turn" })),
    { id: "second-request", at: firstProcess.at + 1, role: "user", kind: "text", text: "Read it again", turnId: "second-turn" },
    secondProcess,
  ];
  const messages = rows.map((row, i) => ({ ...row, parentId: rows[i - 1]?.id ?? null }));
  bot.messages = messages.slice(0, -1);
  bot.sidebarLine = sidebarLineOf(messages.at(-2)!);
  bot.activeLeafId = messages.at(-2)!.id;
  const group: Group = {
    id: "fixture-room", threadId: "fixture-room-thread", name: "Fixture Room", memberIds: [bot.id],
    defaultResponder: { kind: "mentions" },
    bulletin: "", unread: false, createdAt: 1, cwd: bot.cwd, messages: bot.messages, sidebarLine: bot.sidebarLine,
  };
  const action = { type: "messageAdded" as const, threadId: bot.threadId, message: messages.at(-1)! };
  fixture.state = reducer(
    reducer({ ...initialState, bots: [bot], groups: [group] }, action),
    { ...action, threadId: group.threadId },
  );
  const chat = mount(h(ChatView, { bot: fixture.state.bots[0]! }));
  const room = mount(h(GroupView, { group: fixture.state.groups[0]! }));
  await settle();
  for (const { container } of [chat, room]) {
    expect(container.textContent).toContain("Read the folder");
    expect(container.textContent).toContain("Read it again");
    expect.soft([...container.querySelectorAll("[data-folder-trust]")].map(node => node.getAttribute("data-folder-trust")))
      .toEqual(["withheld", "level", "late", "chosen", "passed", "storedNo"]);
    expect.soft(container.textContent).not.toContain("Folder settings allowed for this turn");
    expect.soft(container.textContent).not.toContain(folderTrustProcessName());
  }
  expect.soft(timelineEvents(messages).map(event => event.id)).toEqual(["first-request", ...notices.slice(0, -1).map(notice => notice.id), "second-request"]);
  expect.soft(sidebarBotPreview(fixture.state.bots[0]!)).toBe("Read it again");
  expect.soft(sidebarGroupPreview(fixture.state.groups[0]!, [bot])).toBe("You: Read it again");
  expect(folderTrustDisplayName(folderTrustProcessName())).toBe("Folder settings allowed for this turn. This does not save a trust decision.");
});

it("H109 / MC63 allowlist: a hover drawn before the model list arrives says Custom model, and names the listed model once it does", async () => {
  const bot = botWith("Answer");
  bot.messages[0]!.engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: "murage_selected", connectionId: "shared", capabilityHash: "h", asked: { model: "claude-opus-5" } };
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  const title = () => container.querySelector("[data-mid=answer] .contents[title]")?.getAttribute("title");
  expect.soft(title()).toBe("fuigo, asked for Custom model");
  await act(async () => { await loadKnownModels(); });
  await settle();
  expect(title()).toBe("fuigo, asked for Claude Opus 5");
});

it.each([
  ["table", "| Name | Count |\n| Apples | 2 |\n", "table"],
  ["emphasis", "**Safe** reply with `code`\n", "strong"],
])("renders a %s reply formatted with no stray Markdown text label", async (_name, text, selector) => {
  const hidden = ["neutral", "fixture", "private", "value"].join("_");
  const bot = botWith(redactSecretsInText(`${text}\napi_key=${hidden}`));
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  expect(container.querySelector(selector)).not.toBeNull();
  expect(container.textContent).not.toContain(hidden);
  expect(container.textContent).not.toContain("Markdown text");
  expect(Array.from(container.querySelectorAll("button")).filter(button => button.textContent === "Markdown text")).toHaveLength(0);
  expect(container.querySelector("pre")).toBeNull();
});

it.each([
  ["Turn on", "turn-on", false], ["Not now", "not-now", false],
  ["Yes, keep it", "turn-on", true], ["No, stop it", "not-now", true],
] as const)("H68d %s on the Chief offer sends only that action", async (label, choice, keep) => {
  const title = keep ? "Shall I keep writing your morning note at 7:00?" : "Keep an eye on my day";
  const options = keep ? ["Yes, keep it", "No, stop it"] : ["Turn on", "Not now"];
  const bot = botWith(title);
  bot.messages[0].id = "day-watch-upgrade-offer";
  bot.messages[0].card = {
    title, options, subtitle: "",
  };
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  const button = [...container.querySelectorAll("button")].find(candidate => candidate.textContent === label);
  await act(async () => { button?.click(); });
  const calls = fixture.api.mock.calls.filter(([path]) => path === "/api/routines/day-watch");
  expect(calls.map(([_path, init]) => ({ method: init?.method, body: JSON.parse(String(init?.body)) }))).toEqual([
    { method: "POST", body: { threadId: bot.threadId, choice } },
  ]);
  expect([...container.querySelectorAll("button")].filter(candidate => options.includes(candidate.textContent ?? ""))).toHaveLength(0);
});

it("H109 / MC63 allowlist: the hover names only a listed model, never a Connection, and asks the server for no Connection name", async () => {
  const hidden = ["neutral", "fixture", "private", "value"].join("_");
  const bot = botWith("Answer");
  bot.messages = [
    { id: "listed", at: 1, role: "bot", kind: "text", text: "one", engine: { instanceId: "fuigo", driverKind: "fuigoAgent", model: "murage_selected", connectionId: "shared", capabilityHash: "h", asked: { model: "claude-opus-5" } } },
    { id: "private", at: 2, role: "bot", kind: "text", text: "two", engine: { instanceId: "fuigo", driverKind: "fuigoAgent", model: "murage_selected", connectionId: "shared", capabilityHash: "h", asked: { model: `claude-${hidden}` } } },
    { id: "custom", at: 3, role: "bot", kind: "text", text: "three", engine: { instanceId: "fuigo", driverKind: "openaiChat", model: `Team ${hidden}`, capabilityHash: "h" } },
    { id: "older", at: 4, role: "bot", kind: "text", text: "four", engine: { instanceId: "fuigo", driverKind: "fuigoAgent", model: "murage_selected", connectionId: "shared", capabilityHash: "h" } },
  ];
  fixture.state = { ...initialState, bots: [bot] };
  const lookup = vi.mocked(api);
  lookup.mockResolvedValue({ labels: { shared: `Archive ${hidden}` }, connections: [], outcomes: [], items: [] });
  const { container } = mount(h(ChatView, { bot }));
  await act(async () => { window.dispatchEvent(new Event("murage:provider-connections-changed")); });
  await settle();
  const title = (id: string) => container.querySelector(`[data-mid=${id}] .contents[title]`)?.getAttribute("title");
  expect.soft(title("listed")).toBe("fuigo, asked for Claude Opus 5");
  expect.soft(title("private")).toBe("fuigo, asked for Custom model");
  expect.soft(title("custom")).toBe("fuigo, Custom model");
  expect.soft(title("older")).toBe("fuigo");
  expect.soft(container.innerHTML.toLowerCase()).not.toContain(hidden);
  expect(lookup.mock.calls.filter(([url]) => String(url).includes("/api/provider-connections/labels"))).toHaveLength(0);
});

it("names the model that answered in both the Flux note and the hover, leaving the requested stamp intact", async () => {
  const bot = botWith("Answer");
  const reply = bot.messages[0]!;
  reply.engine = { instanceId: "Flux", driverKind: "openaiChat", model: "deepseek-v4-pro", capabilityHash: "h" };
  reply.servedModel = { routed: "claude-sonnet-5", requested: "deepseek-v4-pro" };
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  expect(container.querySelector("[data-testid=served-model-note]")?.textContent).toBe("Answered by Claude Sonnet 5 (you picked DeepSeek V4 Pro)");
  expect(container.querySelector("[data-mid=answer] .contents[title]")?.getAttribute("title")).toBe("Flux, Claude Sonnet 5");
  expect(reply.engine.model).toBe("deepseek-v4-pro");
});

it("H109 / MC63 allowlist: a Flux answer by a model off the list reads Custom model in the note and the hover", async () => {
  const hidden = ["neutral", "fixture", "private", "value"].join("_");
  const bot = botWith("Answer");
  const reply = bot.messages[0]!;
  reply.engine = { instanceId: "Flux", driverKind: "openaiChat", model: "flux-auto", capabilityHash: "h" };
  reply.servedModel = { routed: `claude-${hidden}`, requested: "flux-auto" };
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  expect.soft(container.querySelector("[data-testid=served-model-note]")?.textContent).toBe("Answered by Custom model (you picked Flux Auto)");
  expect.soft(container.querySelector("[data-mid=answer] .contents[title]")?.getAttribute("title")).toBe("Flux, Custom model");
  expect(container.innerHTML.toLowerCase()).not.toContain(hidden);
});

it.each(["desktop", "paired phone", "shared bot", "shared work"])("H169 renders the current account for a private reader only (%s)", async surface => {
  const bot = botWith("Answer");
  Object.assign(bot, { shared: surface === "shared bot", accountThreadId: bot.threadId });
  bot.tasks = [{ threadId: bot.threadId, ...(surface === "shared work" ? { sharedWork: { teamId: "team" } } : {}) }] as Bot["tasks"];
  const engine = { instanceId: "second", driverKind: "claudeAgent", model: "", capabilityHash: "h" };
  bot.messages[0]!.engine = engine;
  bot.messages.unshift({ ...bot.messages[0]!, id: "prior", text: "Earlier", engine: { ...engine, instanceId: "first" } });
  const displayName = "Fixture notebook";
  fixture.state = { ...initialState, bots: [bot], scopedClient: surface === "paired phone",
    instances: [{ ...engine, displayName }] as unknown as AppState["instances"] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  const expected = surface.startsWith("shared") ? "Claude" : displayName;
  expect.soft(container.querySelector("[data-mid=answer] .contents[title]")?.getAttribute("title")).toBe(expected);
  expect(container.querySelector("[data-testid=engine-divider]")?.textContent).toContain(`Engine changed: ${expected}.`);
  if (expected !== displayName) expect(container.innerHTML).not.toContain(displayName);
});

it("keeps the hidden folder process out of search candidates and results", async () => {
  const bot = botWith("Answer");
  const notices = [
    folderTrustWithheldName(["AGENTS.md"]), folderTrustLevelHeldName(["AGENTS.md"]),
    folderTrustLateName(["AGENTS.md"]), folderTrustChosenName(["AGENTS.md"]),
    folderTrustPassedName("/fixture"), FOLDER_TRUST_STORED_NO_NAME, folderTrustProcessName(), folderTrustProcessName(),
  ].map((name, i): StoredMessage => ({ id: `notice-${i}`, at: i + 1, role: "bot", kind: "activity", tool: { name, ok: true } }));
  for (const showTools of [false, true]) {
    expect.soft(notices.map(row => searchRowRendered(row, showTools))).toEqual([
      true, true, true, true, true, true, false, false,
    ]);
  }

  const gen = { epoch: "fixture", rev: 1 };
  chatsGenHello(gen);
  fixture.state = { ...initialState, bots: [bot] };
  fixture.api.mockImplementationOnce(async () => ({
    connections: [], outcomes: [], items: [], gen,
    hits: [notices[0]!, ...notices.slice(-2)].map(row => ({
      threadId: bot.threadId, botId: bot.id, messageId: row.id, role: row.role, kind: row.kind,
      at: row.at, snippet: row.tool!.name, matchStart: 0, matchLength: 6, onActivePath: true,
    })),
  }));
  vi.useFakeTimers();
  try {
    const { container } = mount(h(SearchResults, { query: "folder", onLanded() {} }));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const heading = container.querySelector("h3");
    expect.soft(heading?.firstChild?.textContent).toBe("Messages");
    expect.soft(heading?.querySelector("span")?.textContent).toBe("1");
    expect.soft(container.querySelectorAll("[data-message-result]")).toHaveLength(1);
    expect.soft(container.textContent).toContain(notices[0]!.tool!.name);
    expect(container.textContent).not.toContain(folderTrustProcessName());
  } finally {
    await act(async () => { chatsGenUnproven(); });
    vi.useRealTimers();
  }
});

it("draws the engine divider on the first drawn row after a hidden folder process", async () => {
  const bot = botWith("Answer from Fuigo");
  const engine = { instanceId: "Fuigo", driverKind: "fuigoAgent", model: "fixture", capabilityHash: "fixture" };
  const process: Message = { id: "process", at: 2, role: "bot", kind: "activity", tool: { name: folderTrustProcessName(), ok: true }, engine };
  bot.messages = [
    { ...bot.messages[0]!, id: "prior", text: "Earlier answer", engine: { ...engine, instanceId: "Earlier" } },
    process,
    { ...bot.messages[0]!, at: 3, engine },
    { ...process, id: "process-only", at: 4, engine: { ...engine, instanceId: "Hidden" } },
  ];
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  const dividers = [...container.querySelectorAll("[data-testid=engine-divider]")];
  expect.soft(dividers.map(divider => divider.closest("[data-mid]")?.getAttribute("data-mid"))).toEqual(["answer"]);
  expect.soft(dividers[0]?.textContent ?? "").toContain("Engine changed: Fuigo.");
  expect(container.querySelector("[data-mid=process], [data-mid=process-only]")).toBeNull();
});

// #10185: Ctrl or Cmd+F in an open dialog opened the find bar of the chat behind it.
it.each(["chat", "room"] as const)("Find in a %s waits for an open dialog and for a key somebody already used", async where => {
  const bot = botWith("An answer");
  const group: Group = {
    id: "fixture-room", threadId: "fixture-room-thread", name: "Fixture Room", memberIds: [bot.id],
    defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: bot.messages,
  };
  fixture.state = { ...initialState, bots: [bot], groups: [group] };
  const { container } = mount(where === "chat" ? h(ChatView, { bot }) : h(GroupView, { group }));
  await settle();
  if (where === "room") {
    expect(container.querySelector('[aria-label="Find in this chat"]')?.getAttribute("title") ?? "").toMatch(/^Find in this chat \(/);
  }
  const find = () => {
    const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { document.body.dispatchEvent(event); });
    return { bar: container.querySelector('[placeholder="Find in this conversation"]') !== null, taken: event.defaultPrevented };
  };
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-modal", "true");
  document.body.append(dialog);
  expect(find()).toEqual({ bar: false, taken: false });
  dialog.remove();
  const used = (event: Event) => event.preventDefault();
  document.body.addEventListener("keydown", used);
  expect(find().bar).toBe(false);
  document.body.removeEventListener("keydown", used);
  expect(find().taken).toBe(true);
  await vi.waitFor(async () => { await settle(); expect(container.querySelector('[placeholder="Find in this conversation"]')).not.toBeNull(); }, 15_000);
  // the open find bar is no dialog: the window's keys go on working beside it
  expect(find()).toEqual({ bar: true, taken: true });
});

for (const where of ["chat", "room"]) it.each(["recovered", "signed in again", "changed engine", "another turn", "still refused"])(`saved Codex 401 belongs to the failed ${where} turn (%s)`, async state => {
  const bot = botWith("");
  vi.stubGlobal("muragebox", { localEngineLogin: {} });
  const engine = { instanceId: "fixture", driverKind: "codex", model: "fixture", capabilityHash: "fixture" };
  bot.messages = [{ id: "error", at: 1, role: "bot", kind: "activity", engine, turnId: "refused", from: { botId: bot.id, name: bot.name, color: bot.color },
    tool: { name: "error: 401 Unauthorized", ok: false, setup: true, authRequired: true } }];
  if (state === "recovered" || state === "another turn") bot.messages.push({ id: "reply", at: 2, role: "bot", kind: "text", text: "Ready", turnId: "next" });
  if (state === "changed engine") bot.modelSelection = { instanceId: "other", model: "other" };
  const selected = state === "changed engine" ? { instanceId: "other", driverKind: "claudeAgent" } : engine;
  const group: Group = { id: "room", threadId: "room-thread", name: "Room", memberIds: [bot.id],
    defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: bot.messages };
  fixture.state = { ...initialState, bots: [bot], groups: [group], instances: [{ ...selected, displayName: "Fixture engine", install: { signInCommand: "fixture login", command: {} },
    snapshot: { state: "available", authenticated: state !== "still refused" && state !== "another turn" },
  }] as unknown as AppState["instances"] };
  const { container } = mount(where === "chat" ? h(ChatView, { bot }) : h(GroupView, { group }));
  await settle();
  expect(container.textContent).toContain("401 Unauthorized");
  if (where === "room") expect(container.textContent?.includes("Sign in to ")).toBe(state === "still refused");
  else {
    const plan = () => [...container.querySelectorAll("[data-engine-choices] button")].some(b => b.textContent === "Use my ChatGPT plan");
    if (state === "still refused") await vi.waitFor(() => expect(plan()).toBe(true));
    else {
      expect(container.querySelector("[data-engine-choices]")).toBeNull();
      expect(container.textContent).not.toContain("Sign in to ");
    }
  }
});

it("OpenClaw refusal is visible with tool calls hidden", async () => {
  const bot = botWith("Hello");
  const name = "OpenClaw works only with No limits for now. Murage can't yet check that it keeps to your protected folders. Pick another AI for this bot, or read about No limits first.";
  bot.messages = [{ id: "refusal", at: 2, role: "bot", kind: "activity", tool: { name, ok: true, notice: true } }];
  fixture.state = { ...initialState, bots: [bot] };
  const chat = mount(h(ChatView, { bot }));
  await settle();
  expect([...chat.container.querySelectorAll('[role="status"]')].map(node => node.textContent)).toContain(name);
});

it("shows the room's translated access notice with tool calls hidden", async () => {
  await setLocale("es");
  try {
    const bot = botWith("");
    const name = "OpenClaw works only with No limits for now. Murage can't yet check that it keeps to your protected folders. Pick another AI for this bot, or read about No limits first.";
    const group: Group = { id: "room", threadId: "room-thread", name: "Room", memberIds: [bot.id],
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1,
      messages: [{ id: "refusal", at: 2, role: "bot", kind: "activity", from: { botId: bot.id, name: bot.name, color: bot.color },
        tool: { name, ok: true, notice: true } }] };
    fixture.state = { ...initialState, bots: [bot], groups: [group] };
    const { container } = mount(h(GroupView, { group }));
    await settle();
    expect([...container.querySelectorAll('[role="status"]')].map(node => node.textContent)).toContainEqual(expect.stringContaining("OpenClaw solo funciona con Sin límites"));
    expect(container.textContent).not.toContain(name);
  } finally { await act(async () => { await setLocale("en"); }); }
});

const missingTools = (labels: string): Message => ({
  id: "missing", at: 3, role: "bot", kind: "activity", turnId: "reply",
  tool: { name: `Murage couldn't use the ${labels} for this reply.`, notice: true, ok: false },
});

it.each([
  ["en", "memory", "Murage couldn't use memory for this reply."],
  ["en", "memory and messaging other bots", "Murage couldn't message other bots or use memory for this reply."],
  ["en", "messaging other bots and memory", "Murage couldn't message other bots or use memory for this reply."],
  ["en", "connected apps, messaging other bots, and memory", "Murage couldn't message other bots, use connected apps, or use memory for this reply."],
  ["en", "browser and messaging other bots", "Murage couldn't message other bots or use the browser for this reply."],
  ["de", "messaging other bots and memory", "anderen Bots Nachrichten senden"],
  ["es", "messaging other bots and memory", "enviar mensajes a otros bots"],
  ["fr", "messaging other bots and memory", "envoyer de messages aux autres bots"],
  ["hi", "messaging other bots and memory", "दूसरे बॉट्स से संदेश के ज़रिए संपर्क"],
  ["ja", "messaging other bots and memory", "他のボットへのメッセージ送信"],
  ["pt-br", "messaging other bots and memory", "enviar mensagens a outros bots"],
  ["zh", "messaging other bots and memory", "向其他机器人发送消息"],
])("shows the missing tools in %s for %s", async (locale, labels, words) => {
  await setLocale(locale);
  try {
    const bot = botWith("Answer");
    bot.messages.push({ ...missingTools(labels), parentId: "answer" });
    fixture.state = { ...initialState, bots: [bot] };
    const { container } = mount(h(ChatView, { bot }));
    await settle();
    expect(container.textContent).toContain(words);
    expect(container.textContent).not.toContain("couldn't use the messaging");
  } finally { await act(async () => { await setLocale("en"); }); }
});

it.each([false, true])("keeps the answer in both sidebar previews after a missing tool, unloaded %s", async unloaded => {
  const bot = botWith("Report ready");
  const answer = { ...bot.messages[0]!, turnId: "reply", from: { botId: bot.id, name: bot.name, color: bot.color } };
  bot.messages = unloaded ? [] : [answer];
  bot.messagesUnloaded = unloaded || undefined;
  bot.activeLeafId = answer.id;
  bot.sidebarLine = sidebarLineOf(answer);
  const group: Group = { id: "room", threadId: "room-thread", name: "Room", memberIds: [bot.id], defaultResponder: { kind: "mentions" },
    bulletin: "", unread: false, createdAt: 1, messages: bot.messages, messagesUnloaded: bot.messagesUnloaded, sidebarLine: bot.sidebarLine };
  fixture.state = { ...initialState, bots: [bot], groups: [group] };
  const step: Message = { id: "step", parentId: answer.id, at: 2, turnId: "reply", role: "bot", kind: "activity", tool: { name: "Read a file", ok: true } };
  const warning = { ...missingTools("messaging other bots and memory"), parentId: step.id };
  for (const threadId of [bot.threadId, group.threadId]) for (const message of [step, warning]) {
    fixture.state = reducer(fixture.state, { type: "messageAdded", threadId, message });
  }
  expect.soft(sidebarBotPreview(fixture.state.bots[0]!)).toBe("Report ready");
  expect.soft(sidebarGroupPreview(fixture.state.groups[0]!, [bot])).toBe("Fixture: Report ready");
  if (!unloaded) {
    const { container } = mount(h(GroupView, { group: fixture.state.groups[0]! }));
    await settle();
    expect(container.textContent).toContain("Murage couldn't message other bots or use memory for this reply.");
  }
});

it.each(["chat", "room"])("shows one omission below the affected Fuigo answer in a %s", async where => {
  const bot = botWith("First answer");
  bot.messages.push({ ...bot.messages[0]!, id: "last", at: 2, parentId: "answer", text: "Second answer", unansweredMessageLeftOut: true });
  bot.messages.push({ ...bot.messages[0]!, id: "more", at: 3, parentId: "last", text: "Third answer", historyLeftOut: true });
  bot.messages.push({ ...bot.messages[0]!, id: "end", at: 4, parentId: "more", text: "Fourth answer", historyLeftOut: true, unansweredMessageLeftOut: true });
  bot.messages[0]!.questionImagesLeftOut = true;
  const group: Group = {
    id: "room", threadId: "room-thread", name: "Room", memberIds: [bot.id], defaultResponder: { kind: "mentions" },
    bulletin: "", unread: false, createdAt: 1, messages: bot.messages,
  };
  fixture.state = { ...initialState, bots: [bot], groups: [group] };
  const { container } = mount(where === "chat" ? h(ChatView, { bot }) : h(GroupView, { group }));
  await settle();
  const note = "Fuigo left out an earlier unanswered message because the request was too long.";
  expect(container.textContent).toContain("Second answer");
  expect(container.textContent!.split(note)).toEqual([expect.stringContaining("Second answer"), expect.any(String)]);
  const pictures = "Fuigo left out pictures from your question because the request was too large.";
  const history = "Fuigo left out some earlier chat history because the request was too long.";
  expect(container.textContent!.split(pictures)).toEqual([expect.stringContaining("First answer"), expect.stringContaining("Second answer")]);
  expect(container.textContent!.split(history)).toEqual([expect.stringContaining("Third answer"), expect.stringContaining("Fourth answer")]);
  const both = "Fuigo left out some chat history and an earlier unanswered message because the request was too long.";
  expect(container.textContent!.split(both)).toEqual([expect.stringContaining("Fourth answer"), expect.any(String)]);
});

it("applies an existing bot revision from its chat notice even after a later message", async () => {
  const bot = botWith("Later");
  bot.messages = [
    { id: "notice", role: "bot", kind: "options", at: 1, card: { botReviewId: bot.id, title: "Review", subtitle: "Read the changes", options: [] } },
    { id: "later", parentId: "notice", role: "user", kind: "text", at: 2, text: "Later" },
  ];
  bot.activeLeafId = "later";
  fixture.state = { ...initialState, bots: [bot] };
  const path = `/api/bots/${bot.id}/review`, digest = "a".repeat(64);
  const review = { surface: "computer", digest, spec: { ...bot, role: "Writer", instructions: "Draft", alwaysAllow: [],
    pendingRevision: { byThreadId: "proposal", fields: { instructions: "Check sources" } } } };
  const fallback = fixture.api.getMockImplementation()!;
  fixture.api.mockImplementation(async (url, init) => url === path && !init?.method ? { ...await fallback(url), ...review } : fallback(url, init));
  try {
    const { container } = mount(h(ChatView, { bot }));
    const apply = await vi.waitFor(async () => {
      await settle();
      const button = [...container.querySelectorAll("button")].find(button => button.textContent === "Apply");
      expect(button).toBeDefined();
      return button;
    });
    expect(container.querySelector("ins")?.textContent).toBe("Check sources");
    await act(async () => { apply!.click(); });
    const posts = fixture.api.mock.calls.filter(([url, init]) => url === path && init?.method === "POST");
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { action: "activate", items: [{ id: bot.id, digest }], seen: { renderer: "bot-review@1", digest } },
    ]);
  } finally { fixture.api.mockImplementation(fallback); }
});

for (const where of ["chat", "room"]) it.each(["current", "updated", "switched", "unknown"])(
  `OpenCode offers the failed ${where} installation's update (%s)`, async state => {
    const bot = botWith("");
    const engine = { instanceId: "fixture", driverKind: "opencodeGo", model: "fixture", capabilityHash: "fixture" };
    bot.messages = [{ id: "error", at: 1, role: "bot", kind: "activity", engine, turnId: "failed", from: { botId: bot.id, name: bot.name, color: bot.color },
      tool: { name: "error: Update OpenCode to use this chat.", ok: false, errorKind: "opencode_update" } }];
    if (state === "switched") bot.modelSelection = { instanceId: "other", model: "fixture" };
    const group: Group = { id: "room", threadId: "room-thread", name: "Room", memberIds: [bot.id],
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: bot.messages };
    const version = state === "updated" ? "1.19.6" : state === "unknown" ? undefined : "1.15.11";
    fixture.state = { ...initialState, bots: [bot], groups: [group], instances: [{ ...engine, instanceId: bot.modelSelection.instanceId,
      displayName: "OpenCode", snapshot: { state: "available", authenticated: true, version } }] as unknown as AppState["instances"] };
    fixture.api.mockImplementation(async () => ({ connections: [], outcomes: [], items: [], npmUpdate: true, message: "" }));
    const { container } = mount(where === "chat" ? h(ChatView, { bot }) : h(GroupView, { group }));
    await settle();
    const update = () => [...container.querySelectorAll("button")].find(b => b.textContent === "Update OpenCode");
    const requests = () => fixture.api.mock.calls.filter(([url]) => url.startsWith("/api/engine-management/"));
    if (state !== "current") {
      expect(requests()).toEqual([]);
      expect(update()).toBeUndefined();
      return;
    }
    await vi.waitFor(() => expect(update()).toBeDefined());
    expect(container.textContent).toContain("Update OpenCode to use this chat.");
    expect(requests().filter(([, init]) => init?.method === "POST")).toEqual([]);
    await act(async () => update()!.click());
    expect(requests().filter(([, init]) => init?.method === "POST")).toEqual([
      ["/api/engine-management/fixture", { method: "POST", body: JSON.stringify({ action: "update-npm" }) }],
    ]);
  });

it("A8 Stop in the morning notice pauses only its own routine", async () => {
  const bot = botWith("Morning brief");
  bot.messages[0].id = "day-watch-notice";
  bot.messages[0].murage = { kind: "milestone", routineId: "brief" };
  fixture.state = { ...initialState, bots: [bot], routines: [{
    id: "brief", botId: bot.id, enabled: true, runOn: "ember", target: "bot", name: "Morning brief", prompt: "Read",
    schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: null, createdAt: 1, updatedAt: 1,
  }] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  const stop = [...container.querySelectorAll("button")].find(candidate => candidate.textContent === "Stop");
  await act(async () => { stop?.click(); });
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateRoutine", routineId: "brief", patch: { enabled: false } });
  expect(container.textContent).toContain("08:00");
});
