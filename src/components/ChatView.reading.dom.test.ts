// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type AppState, type Bot } from "../state/store";
import { redactSecretsInText } from "../../server/redact";
import { ChatView } from "./ChatView";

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
