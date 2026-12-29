// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// The calendar's quick form: Enter in the title saves. A second or held Enter while that save is out makes no second event.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";
import { initialState } from "../state/store";

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn() }));
vi.mock("../state/store", async original => ({ ...await original<typeof import("../state/store")>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock("../lib/use-surface", () => ({ useDesktopSurface: () => true, useSurfaceState: () => ({ desktop: true, confirmed: true }) }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: "linux" } }, ready: true }) }));
const { QuickComposer } = await import("./RoutineCalendarPage");

const bot = { id: "b", name: "Fixture bot", threadId: "t", hidden: false };
let restore: () => void, posts: string[], answer: Array<{ yes: (value: unknown) => void; no: (cause: Error) => void }>;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  posts = []; answer = [];
  fixture.state = { ...initialState, bots: [bot] };
  fixture.api.mockReset().mockImplementation((path: string, init?: { method?: string }) => {
    if (path === "/api/owner/timezone") return Promise.resolve({ timeZone: "UTC" });
    if (init?.method !== "POST") return Promise.resolve({ calls: [] });
    posts.push(path);
    return new Promise((yes, no) => { answer.push({ yes, no }); });
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

async function open(kind: "routine" | "call") {
  const seed = { kind, at: Date.now() + 86_400_000, durationMinutes: 30, botIds: ["b"], name: "Morning notes", description: "Write the notes", recurrence: "daily" as const };
  const done = { onClose: vi.fn(), onSavedRoutine: vi.fn(), onSavedCall: vi.fn(), onMore: vi.fn() };
  const render = () => mount(h(QuickComposer, { seed, bots: [bot] as never, ...done }));
  const view = render();
  await flush();
  return { done, render, view, title: document.querySelector<HTMLInputElement>("input")! };
}

it.each([["routine", "/api/routines"], ["call", "/api/calendar-calls"]] as const)("Enter pressed twice, then held, makes one %s", async (kind, path) => {
  const { title, done } = await open(kind);
  // two presses before the first render that could disable anything, then one after it, then the key held down
  await act(async () => { for (let i = 0; i < 2; i++) title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  press("Enter", title); press("Enter", title, { repeat: true });
  await flush();
  expect(posts).toEqual([path]);
  await act(async () => { answer[0]!.yes({ routine: { id: "r", name: "n", schedule: {} }, call: { id: "c", name: "n", schedule: {} } }); });
  await flush();
  expect(done.onClose).toHaveBeenCalledOnce();
});

it("a refused save can be tried again with Enter, and a held key alone never tries", async () => {
  const { title } = await open("routine");
  press("Enter", title); await flush();
  await act(async () => { answer[0]!.no(new Error("Not now")); }); await flush();
  press("Enter", title, { repeat: true }); await flush();
  expect(posts).toHaveLength(1);
  press("Enter", title); await flush();
  expect(posts).toHaveLength(2);
});

it("More options opens no second form while a save is out, and opens it after a refusal", async () => {
  const { title, done } = await open("routine");
  const more = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "More options")!;
  // the press lands before the first render that could disable it, then after it
  await act(async () => { title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); more().click(); });
  await flush();
  await act(async () => { more().click(); });
  expect(posts).toHaveLength(1);
  expect(done.onMore).not.toHaveBeenCalled();
  await act(async () => { answer[0]!.no(new Error("Not now")); }); await flush();
  await act(async () => { more().click(); });
  expect(done.onMore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Morning notes", description: "Write the notes" }));
});

it("a remounted Quick form waits for the pending save and keeps later words", async () => {
  const { title, view, render, done } = await open("routine");
  press("Enter", title);
  view.unmount();
  render(); await flush();
  const field = document.querySelector<HTMLInputElement>("input")!;
  press("Enter", field);
  expect(posts).toEqual(["/api/routines"]);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Later notes");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => answer[0]!.yes({ routine: { id: "r", name: "Morning notes", schedule: {} } }));
  expect(done.onClose).not.toHaveBeenCalled();
  expect(field.value).toBe("Later notes");
  press("Enter", field);
  expect(posts).toHaveLength(2);
  await act(async () => answer[1]!.yes({ routine: { id: "r2", name: "Later notes", schedule: {} } }));
  expect(done.onClose).toHaveBeenCalledOnce();
});
