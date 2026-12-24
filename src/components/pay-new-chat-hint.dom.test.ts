// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// q1025-payhint (MAIN-RULING :17237): the chat shows the server's hinted payment refusal (server/turn-policy.ts
// posted as an owner transcript row) in the owner's language. The refusal without the hint stays as it came.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type AppState, type Bot } from "../state/store";
import { setLocale } from "@/lib/i18n";
import { ChatView } from "./ChatView";

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({ connections: [], outcomes: [], items: [] })),
}));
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
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); await setLocale("en"); });

const REFUSED = "I couldn't verify owner authority for this payment. Nothing was paid.";
const HINTED = `${REFUSED} Ask again in a new chat.`;
const botWith = (text: string, role: "bot" | "user"): Bot => ({
  id: "pay-bot", name: "Fixture", threadId: "pay-thread", color: "blue",
  title: "Fixture", description: "", notifications: false, unread: false, activity: "idle", busy: false, tasks: [],
  modelSelection: { instanceId: "fixture", model: "fixture" },
  messages: [{ id: "refusal", at: 1, role, kind: "text", text }],
});
const shown = async (text: string, locale: string, role: "bot" | "user" = "bot") => {
  await setLocale(locale);
  const bot = botWith(text, role);
  fixture.state = { ...initialState, bots: [bot] };
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  return container.textContent ?? "";
};

it.each([
  ["de", "Frag in einem neuen Chat noch einmal."],
  ["ja", "新しいチャットでもう一度依頼してください。"],
])("shows the hinted payment refusal in %s", async (locale, hint) => {
  const text = await shown(HINTED, locale);
  expect(text).toContain(hint);
  expect(text).not.toContain("Ask again in a new chat.");
});

it("shows the hinted refusal in English as the server wrote it, and the refusal without the hint as it came", async () => {
  expect(await shown(HINTED, "en")).toContain(HINTED);
  expect(await shown(REFUSED, "de")).toContain(REFUSED);
});

it("keeps the owner's own text in the language they typed", async () => {
  expect(await shown(HINTED, "de", "user")).toContain(HINTED);
});
