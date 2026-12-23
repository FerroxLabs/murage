// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { api, initialState, type AppState, type Bot } from "../state/store";
import { redactSecretsInText } from "../../server/redact";
import { ChatView } from "./ChatView";
import { loadKnownModels } from "../../shared/catalog-model-label";

const fixture = vi.hoisted(() => ({
  state: {} as AppState, dispatch: vi.fn(),
  api: vi.fn(async (_path: string, _init?: RequestInit) => ({ connections: [], outcomes: [], items: [] })),
}));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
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

it.each([["Turn on", "turn-on"], ["Not now", "not-now"]] as const)("H68d %s on the Chief offer sends only that action", async (label, choice) => {
  const bot = botWith("Keep an eye on my day");
  bot.messages[0].id = "day-watch-upgrade-offer";
  bot.messages[0].card = {
    title: "Keep an eye on my day", options: ["Turn on", "Not now"], subtitle: "",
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
  expect([...container.querySelectorAll("button")].filter(candidate => ["Turn on", "Not now"].includes(candidate.textContent ?? ""))).toHaveLength(0);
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
