// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #8240: a new line in a list starts the next item, and a new line on an empty item ends the list. The real Composer.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, frame, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { beginDraftSend, readComposerDraft, setDraftSubject, settleDraftSend } from "../lib/drafts";
import { initialState, type Bot } from "../state/store";
import { Composer } from "./Composer";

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
const sends = () => fixture.dispatch.mock.calls.map(([a]) => a as { type: string; text?: string }).filter((a) => a.type === "send");
const textarea = () => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
let restore: () => void;
let touch = false;
function start() {
  const chat = fresh("Fixture");
  setDraftSubject("owner");
  fixture.state = { ...initialState, config: { profile: { subject: "owner" } }, instances: [], bots: [chat], selectedId: chat.id };
  return { chat, view: mount(h(Composer, { key: chat.threadId, bot: chat })) };
}
/** The box as the owner left it: `|` is the caret. */
async function write(marked: string) {
  await frame(); // Opening a thread puts the caret at the end of its draft on the first frame.
  const at = marked.indexOf("|");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), marked.replace("|", ""));
    textarea().setSelectionRange(at, at);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Presses the key; where nobody took it, the browser writes its own new line. */
async function newLine(init: KeyboardEventInit) {
  const event = press("Enter", textarea(), init);
  await frame();
  const { value, selectionStart } = textarea();
  return event.defaultPrevented ? `${value.slice(0, selectionStart)}|${value.slice(selectionStart)}` : "the browser's own";
}

beforeAll(() => {
  restore = installDOMHarness();
  Element.prototype.scrollIntoView ??= () => {};
  (globalThis as { CSS?: { escape(value: string): string } }).CSS ??= { escape: (value: string) => value };
  window.matchMedia = ((query: string) => ({ matches: touch && query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.api.mockImplementation(async () => ({}));
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })));
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
});

it("keeps the words after the selected model was unavailable", async () => {
  const { chat, view } = start();
  await write("my message|");
  const id = `bot:${chat.id}:${chat.threadId}`;
  let sendId = "";
  await act(async () => {
    const begun = await beginDraftSend(id, readComposerDraft(id), (s, content) => ({
      sendId: s, kind: "bot", botId: chat.id, threadId: chat.threadId, text: content.text, at: Date.now(), attempts: 0,
    }));
    if (!begun.ok) throw new Error(begun.reason);
    sendId = begun.sendId;
    await settleDraftSend(id, sendId, undefined, "acked");
  });
  expect(textarea().value).toBe("");
  const messages = [
    { id: "request", role: "user", kind: "text", sendId, text: "my message" },
    { id: "answer", role: "bot", kind: "activity", tool: { name: "error: model", ok: false, errorKind: "model_unavailable", sourceMessageId: "request" } },
  ] as Bot["messages"];
  view.rerender(h(Composer, { key: chat.threadId, bot: { ...chat, messages } }));
  await settle();
  expect(textarea().value).toBe("my message");
  expect(sends()).toEqual([]);
});

describe.each([["Shift+Enter with a keyboard", false, { shiftKey: true }], ["Return on a phone", true, {}]] as const)("%s", (_name, phone, init) => {
  it.each([
    ["- milk|", "- milk\n- |"],
    ["Buy:\n* milk|\nthanks", "Buy:\n* milk\n* |\nthanks"],
    ["  1. one|", "  1. one\n  2. |"],
    ["9) nine|", "9) nine\n10) |"],
    ["- one| two", "- one\n- | two"],
    ["- milk\n- |", "- milk\n|"],
  ])("%j goes on as %j", async (before, after) => {
    touch = phone; start();
    await write(before);
    expect(await newLine(init)).toBe(after);
    expect(sends()).toEqual([]);
  });

  it.each(["milk|", "-milk|", "3.5 litres|", "|- milk", "-| milk"])("%j is no list item to go on with", async before => {
    touch = phone; start();
    await write(before);
    expect(await newLine(init)).toBe("the browser's own");
  });

  it("a candidate Enter changes nothing", async () => {
    touch = phone; start();
    await write("- みるく|");
    expect(await newLine({ ...init, isComposing: true })).toBe("the browser's own");
  });
});

it("Enter still sends a list", async () => {
  touch = false; start();
  await write("- milk|");
  press("Enter", textarea());
  await act(async () => { await vi.waitFor(() => expect(sends().map(a => a.text)).toEqual(["- milk"]), 5_000); });
});

it("goes in as typed text where the browser can, so Undo still walks back through the draft", async () => {
  touch = false; start();
  const typed: string[][] = [];
  document.execCommand = ((command: string, _ui: boolean, text: string) => {
    typed.push([command, text]);
    const box = textarea(), { value, selectionStart, selectionEnd } = box;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value.slice(0, selectionStart) + text + value.slice(selectionEnd));
    box.setSelectionRange(selectionStart + text.length, selectionStart + text.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }) as typeof document.execCommand;
  try {
    await write("- milk|");
    expect(await newLine({ shiftKey: true })).toBe("- milk\n- |");
    expect(await newLine({ shiftKey: true })).toBe("- milk\n|");
    expect(typed).toEqual([["insertText", "\n- "], ["delete", ""]]);
  } finally { Reflect.deleteProperty(document, "execCommand"); }
});
