// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The chat's one Stop (1.0.28): there while a turn runs in this chat and only then, in the owner's language, and what it asks
// of the server. Where it stands beside a card is measured in a browser (src/e2e/chat-bar-widths.human.spec.ts).
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { setLocale } from "@/lib/i18n";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ useStore: () => ({ state: {}, dispatch }) }));
vi.mock("@/lib/chat-previews", () => ({ useChatResource: () => ({ eligible: false, loading: false }) }));
vi.mock("@/lib/focus-message", () => ({ landOnSearchHit: vi.fn() }));
const { StopTurn } = await import("./StopTurn");
const { ChatFindBar } = await import("./ChatFindBar");
const { ComposerInjectNow } = await import("./ComposerInjectNow");
const { StillWorkingLine } = await import("./shell/StillWorkingLine");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); dispatch.mockClear(); await setLocale("en"); });

const show = (props: object) => mount(createElement(StopTurn, props)).container.querySelector("button");
const bot = { id: "b", threadId: "t", busy: true };
const room = { id: "g", threadId: "t", workingThreads: { t: true } };

it.each([["in the message box", {}], ["under a card", { alone: true }]])("%s: stops this chat's turn and nothing more", (_where, form) => {
  for (const [chat, asks] of [
    [{ bot }, { type: "interrupt", botId: "b", threadId: "t", queueIds: [] }],
    [{ group: room }, { type: "interruptGroup", groupId: "g", threadId: "t" }],
  ] as const) {
    const stop = show({ ...chat, ...form })!;
    act(() => stop.click());
    expect(dispatch.mock.calls).toEqual([[asks]]);
    dispatch.mockClear();
  }
});

it("is not there when nothing runs in this chat", () => {
  expect(show({ bot: { ...bot, busy: false }, alone: true })).toBeNull();
  expect(show({ group: { ...room, workingThreads: { other: true } }, alone: true })).toBeNull();
});

it.each([["de", "Diesen Durchgang stoppen", "Stopp"], ["es", "Detener este turno", "Detener"]])("speaks %s", async (locale, label, short) => {
  await setLocale(locale);
  const stop = show({ bot, alone: true })!;
  expect([stop.getAttribute("aria-label"), stop.title, stop.textContent]).toEqual([label, short, short]);
});

it("it is one Stop at every window height, in a bot's own chat as in a room: the header's in a low window, the message box's or the card's otherwise", () => {
  for (const low of [false, true]) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-height: 500px)" && low, addEventListener: () => {}, removeEventListener: () => {} }));
    for (const alone of [false, true]) {
      for (const chat of [{ group: room }, { bot }]) {
        expect([show({ ...chat, alone }), show({ ...chat, header: true })].map(Boolean), `low: ${low}, card: ${alone}`).toEqual([!low, low]);
      }
    }
  }
  vi.unstubAllGlobals();
});

it("where the page has no chat header (Today's box for the Chief) it stays in the box, in a low window too", () => {
  for (const low of [false, true]) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-height: 500px)" && low, addEventListener: () => {}, removeEventListener: () => {} }));
    expect(show({ bot, noHeader: true }), `low: ${low}`).not.toBeNull();
    expect(show({ bot: { ...bot, busy: false }, noHeader: true })).toBeNull();
  }
  vi.unstubAllGlobals();
});

it("after ten quiet minutes the line under the header asks what takes long and has no Stop of its own: the chat's one Stop lets no waiting message run", () => {
  for (const low of [false, true]) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-height: 500px)" && low, addEventListener: () => {}, removeEventListener: () => {} }));
    const line = mount(createElement(StillWorkingLine, { bot: { ...bot, turnStartedAt: Date.now() - 3_600_000 }, messages: [] })).container;
    expect([...line.querySelectorAll("button")].map((button) => button.textContent), `low: ${low}`).toEqual(["Ask what is taking so long"]);
  }
  vi.unstubAllGlobals();
});

it("each turn has a Stop of its own: held down while the next one begins, it is not that one's", () => {
  const app = mount(createElement(StopTurn, { bot: { ...bot, turnStartedAt: 1 } }));
  const held = app.container.querySelector("button")!;
  app.rerender(createElement(StopTurn, { bot: { ...bot, turnStartedAt: 1 } }));
  expect(app.container.querySelector("button")).toBe(held);
  app.rerender(createElement(StopTurn, { bot: { ...bot, turnStartedAt: 2 } }));
  expect(app.container.querySelector("button")).not.toBe(held);
  act(() => held.click());
  expect(dispatch).not.toHaveBeenCalled();
  act(() => app.container.querySelector("button")!.click());
  expect(dispatch.mock.calls).toEqual([[{ type: "interrupt", botId: "b", threadId: "t", queueIds: [], turnStartedAt: 2 }]]);
});

it("find and inject speak German", async () => {
  await setLocale("de");
  const find = mount(createElement(ChatFindBar, { threadId: "t", onClose: () => {} })).container;
  expect([...find.querySelectorAll("input,button")].map((one) => one.getAttribute("aria-label"))).toEqual(["In dieser Unterhaltung suchen", "Vorheriges Ergebnis", "Nächstes Ergebnis", "Suche schließen"]);
  expect(find.querySelector("input")!.placeholder).toBe("In dieser Unterhaltung suchen");
  const inject = mount(createElement(ComposerInjectNow, { onInject: () => {} })).container, button = inject.querySelector("button")!;
  expect([inject.textContent, button.getAttribute("aria-label"), button.title]).toEqual(["jetzt senden", "Vorgemerkte Nachricht jetzt senden", "Diesen Durchgang unterbrechen und die vorgemerkte Nachricht jetzt senden"]);
});
