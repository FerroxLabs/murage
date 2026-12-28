// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the moment a reply finishes does to somebody reading it: the words they selected stay selected, and the last rows do not jump.
// The real ChatView; the store and the reply being written are set as the app sets them.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type AppState, type Bot } from "../state/store";

const fixture = vi.hoisted(() => ({ state: {} as AppState, streaming: {} as Record<string, string> }));
vi.mock("@/state/store", async original => {
  const real = await original<typeof import("../state/store")>();
  return { ...real, useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {} }), useStoreActions: () => ({ dispatch: () => {} }),
    useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state), useStoreSnapshot: () => () => fixture.state, api: async () => ({}),
    useStreaming: () => ({ streaming: fixture.streaming, reasoning: {}, plan: {}, helpers: { live: {}, runs: {} } }) };
});
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
const { ChatView } = await import("./ChatView");

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("CSS", { escape: (text: string) => text }); // jsdom has none
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { getSelection()?.removeAllRanges(); cleanup(); });
afterAll(() => { restore?.(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); });

const REPLY = "The first paragraph holds a **bold** word.\n\nThe second paragraph is the one being read.";
const asked = { id: "u1", role: "user", kind: "text", text: "Tell me", at: 1 };
const answered = { id: "b1", role: "bot", kind: "text", text: REPLY, at: 2 };
const bot = (messages: unknown[], busy: boolean) => ({ id: "nova", name: "Nova", color: "orange", threadId: "t1", busy, activity: busy ? "working" : "idle", messages, tasks: [],
  modelSelection: { instanceId: "x", model: "m" }, turnStartedAt: 1 }) as unknown as Bot;
const show = (messages: unknown[], busy: boolean, streaming: string) => {
  fixture.streaming = streaming ? { t1: streaming } : {};
  const shown = bot(messages, busy);
  fixture.state = { ...initialState, bots: [shown], instances: [] };
  return h(ChatView, { bot: shown });
};
async function reading(text = REPLY) {
  const chat = mount(show([asked], true, text));
  await settle();
  const live = chat.container.querySelector("[data-testid=live-reply]")!;
  expect(live?.textContent, "setup: the reply is being written on the screen").toContain("second paragraph");
  return { chat, live, to: async (messages: unknown[], busy: boolean, streaming: string) => { await act(async () => { chat.rerender(show(messages, busy, streaming)); }); await settle(); } };
}
/** Selects `words` as a drag would: from the end towards the start when `backwards`. */
function select(root: Element, words: string, backwards = false) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const at = node.nodeValue!.indexOf(words); if (at < 0) continue;
    if (backwards) getSelection()!.setBaseAndExtent(node, at + words.length, node, at); else getSelection()!.setBaseAndExtent(node, at, node, at + words.length);
    return;
  }
  throw new Error(`setup: ${words} is not on the screen`);
}

it("words selected in a reply stay selected when it finishes, whichever of the two updates lands first", async () => {
  for (const order of ["message first", "stream first", "together"]) {
    const view = await reading();
    select(view.live, "second paragraph", order === "stream first");
    if (order === "message first") await view.to([asked, answered], true, REPLY);
    if (order === "stream first") await view.to([asked], true, "");
    await view.to([asked, answered], false, "");
    expect(view.chat.container.querySelector("[data-testid=live-reply]"), "setup: the live bubble is gone").toBeNull();
    const row = view.chat.container.querySelector('[data-mid="b1"]')!;
    expect(getSelection()!.toString(), order).toBe("second paragraph");
    expect(row.contains(getSelection()!.anchorNode), order).toBe(true);
    if (order === "stream first") expect(getSelection()!.anchorOffset).toBeGreaterThan(getSelection()!.focusOffset);
    getSelection()!.removeAllRanges(); cleanup();
  }
});
it("a finished reply takes nobody's selection: one made elsewhere stays, and none appears where there was none", async () => {
  const none = await reading();
  await none.to([asked, answered], false, "");
  expect(getSelection()!.toString()).toBe("");
  cleanup();
  const other = await reading();
  select(other.chat.container.querySelector('[data-mid="u1"]')!, "Tell");
  await other.to([asked, answered], false, "");
  expect(getSelection()!.toString()).toBe("Tell");
});
it("words the finished message does not have are not selected in it", async () => {
  const view = await reading();
  select(view.live, "second paragraph");
  await view.to([asked, { ...answered, text: "Something else altogether, and enough of it that the same places in the text exist here too, far past the end of the first reply." }], false, "");
  expect(getSelection()!.toString()).toBe("");
});
it("the working line leaves its room behind, so the last rows hold still; an empty chat has none", async () => {
  const view = await reading();
  expect(view.chat.container.querySelector("[data-turn-room]")).toBeNull();
  await view.to([asked, answered], false, "");
  const room = view.chat.container.querySelector("[data-turn-room]");
  expect(room, "the room of the line that went").not.toBeNull();
  expect(room!.className.split(" ")).toContain("h-9"); // the 36 px mascot it stands in for
  expect(room!.getAttribute("aria-hidden")).toBe("true");
  cleanup();
  const empty = mount(show([], false, "")); await settle();
  expect(empty.container.querySelector("[data-turn-room]")).toBeNull();
});
