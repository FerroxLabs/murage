// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page of a taken browser: which keys and taps reach it, and which stay in Murage.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { openLayers } from "../lib/layers";
import { cleanup, gate, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { BrowserLiveView } from "./BrowserLiveView";
import { CommandPalette, type CommandPaletteProps } from "./CommandPalette";
import { CommandPaletteHost } from "./CommandPaletteHost";
import { HelpHost, setHelpKeyHandler } from "./help/HelpHost";
import { LazyOverlay } from "./LazyOverlay";

vi.mock("../state/store", () => ({ useStore: () => ({ state: { bots: [], groups: [], pageIntent: {} }, dispatch: () => {} }), api: async () => ({}) }));

let restore: () => void;
const sent = vi.fn();
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  sent.mockReset();
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  HTMLElement.prototype.setPointerCapture = () => {};
  HTMLCanvasElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 640, 400);
});
afterEach(cleanup);

const view = (held = true) => h(BrowserLiveView, { frame: null, generation: 1, held, onInput: sent });
const canvas = () => document.querySelector("canvas")!;
const pointer = (type: string, pointerType: string) => act(() => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 100, clientY: 50, buttons: type === "pointerup" ? 0 : 1 });
  Object.assign(event, { pointerId: 1, pointerType });
  canvas().dispatchEvent(event);
});
const tap = (pointerType: string) => { pointer("pointerdown", pointerType); pointer("pointerup", pointerType); };
/** One key, down and up, where the focus is. */
const press = (key: string, init: KeyboardEventInit = {}, upInit: KeyboardEventInit = init) => {
  const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { document.activeElement!.dispatchEvent(down); });
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...upInit })); });
  return down;
};
const keys = () => sent.mock.calls.map(([event]) => event).filter(event => event.type === "input_keyboard").map(event => `${event.eventType} ${event.key}`);

it.each(["touch", "mouse"])("a %s press clicks the page and gives it the keys; no hidden field takes text for it", pointerType => {
  mount(view()); tap(pointerType);
  expect(sent.mock.calls.map(([event]) => event.eventType)).toEqual(["mousePressed", "mouseReleased"]);
  expect(document.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
  expect(document.activeElement).toBe(canvas());
});

it.each(["touch", "mouse"])("after a %s press, Delete, the function keys and every other key reach the page", pointerType => {
  mount(view()); tap(pointerType);
  const pressed = ["Delete", "F2", "F5", "Backspace", "Escape", "ArrowLeft", "PageDown", "a", "?"];
  for (const key of pressed) expect(press(key).defaultPrevented, key).toBe(true);
  expect(keys()).toEqual(pressed.flatMap(key => [`keyDown ${key}`, `keyUp ${key}`]));
});

it("a page nobody took gets nothing", () => {
  mount(view(false)); tap("touch"); canvas().focus(); press("Enter");
  expect(sent).not.toHaveBeenCalled();
});

it("Enter reaches the page as a real Enter", () => {
  mount(view()); canvas().focus();
  press("Enter", { code: "Enter", keyCode: 13 });
  // Chromium submits a form and starts a new line only for an Enter that carries its text
  expect(sent.mock.calls[0]![0]).toMatchObject({ eventType: "keyDown", key: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
});

it.each([{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }])("the Enter that confirms a candidate (%j) never reaches the page, its release neither", signal => {
  mount(view()); canvas().focus();
  press("Enter", { code: "Enter", ...signal }, { code: "Enter", keyCode: 13 });
  expect(keys()).toEqual([]);
  press("Enter", { code: "Enter", keyCode: 13 });
  expect(keys(), "the next one is the page's").toEqual(["keyDown Enter", "keyUp Enter"]);
});

it("the key that opens Help does not reach the page, and a question mark for the page does not open Help", () => {
  const open = vi.fn();
  const unregister = setHelpKeyHandler({ isOpen: () => false, open, close: () => {} });
  try {
    mount(view()); canvas().focus();
    press("/", { code: "Slash", ctrlKey: true });
    expect(open).toHaveBeenCalledTimes(1);
    expect(keys()).toEqual([]);
    press("?", { code: "Slash", shiftKey: true });
    expect(keys()).toEqual(["keyDown ?", "keyUp ?"]);
    expect(open).toHaveBeenCalledTimes(1);
  } finally { unregister(); }
});

it.each([{ ctrlKey: true }, { metaKey: true }])("the key that opens Murage's search (%j) does not reach the page", modifier => {
  const changed = vi.fn();
  mount(h("div", null, view(), h(CommandPaletteHost, { onOpenChange: changed, palette: gate<CommandPaletteProps>() })));
  canvas().focus(); changed.mockReset();
  press("k", { code: "KeyK", ...modifier });
  expect(changed).toHaveBeenLastCalledWith(true);
  expect(keys()).toEqual([]);
});

it("in the browser's own window, which has no Murage search, that key is the page's", () => {
  mount(view()); canvas().focus();
  expect(press("k", { code: "KeyK", ctrlKey: true }).defaultPrevented).toBe(true);
  expect(keys()).toEqual(["keyDown k", "keyUp k"]);
});

const mod = { mac: { metaKey: true }, other: { ctrlKey: true } };
it.each(["mac", "other"] as const)("search still loading (%s): the paste and the Enter that follow Mod+K at once stay out of the page, and after the search the page has the keys again", async system => {
  const chunk = gate<CommandPaletteProps>();
  mount(h("div", null, view(), h(CommandPaletteHost, { palette: chunk })));
  canvas().focus();
  press("k", { code: "KeyK", ...mod[system] });
  expect(openLayers().map(layer => layer.kind)).toEqual(["palette"]);
  expect(document.activeElement, "the search has no field yet").toBe(canvas());
  press("v", { code: "KeyV", ...mod[system] }); press("Enter", { code: "Enter", keyCode: 13 }); press("a", { code: "KeyA" });
  expect(sent).not.toHaveBeenCalled();
  await chunk.resolve(CommandPalette); await settle();
  expect(document.activeElement?.tagName).toBe("INPUT");
  press("v", { code: "KeyV", ...mod[system] }); press("Escape", { code: "Escape" }); await settle();
  expect(openLayers()).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(canvas());
  press("v", { code: "KeyV", ...mod[system] });
  expect(keys()).toEqual(["keyDown v", "keyUp v"]);
});

it.each([["Escape", {}], ["k", { metaKey: true }]] as const)("search still loading: the %s that closes it stays out of the page", async (key, modifier) => {
  mount(h("div", null, view(), h(CommandPaletteHost, { palette: gate<CommandPaletteProps>() })));
  canvas().focus();
  press("k", { code: "KeyK", metaKey: true }); press(key, { code: key, ...modifier }); await settle();
  expect(openLayers()).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
});

it("a key the page has down when the search opens is released there", () => {
  mount(h("div", null, view(), h(CommandPaletteHost, { palette: gate<CommandPaletteProps>() })));
  canvas().focus();
  const event = (type: string, key: string, code: string) => act(() => { canvas().dispatchEvent(new KeyboardEvent(type, { key, code, metaKey: true, bubbles: true, cancelable: true })); });
  event("keydown", "Meta", "MetaLeft"); event("keydown", "k", "KeyK"); event("keyup", "k", "KeyK"); event("keyup", "Meta", "MetaLeft");
  expect(keys()).toEqual(["keyDown Meta", "keyUp Meta"]);
});

it("a Murage window that is still loading over the page has the keys", () => {
  const { Component } = gate();
  mount(h("div", null, view(), h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onRetry: () => {}, onDismiss: () => {} }, h(Component))));
  canvas().focus(); press("Enter", { code: "Enter" });
  expect(sent).not.toHaveBeenCalled();
});

it("the panel the page is shown in does not hold its keys back", () => {
  mount(h(LazyOverlay, { name: "computer", kind: "window", covers: "while-loading", onRetry: () => {}, onDismiss: () => {} }, view()));
  canvas().focus(); press("a", { code: "KeyA" });
  expect(keys()).toEqual(["keyDown a", "keyUp a"]);
});

it("Help takes the keys, and neither the Escape that closes it nor its release reaches the page", async () => {
  mount(h("div", null, view(), h(HelpHost, { surface: "desktop", noEngines: false, enginesOff: false, firstRun: false } as never)));
  canvas().focus();
  press("/", { code: "Slash", ctrlKey: true });
  expect(document.activeElement?.closest("[data-help-panel]")).not.toBeNull();
  press("Escape", { code: "Escape" });
  expect(document.querySelector("[data-help-panel]")).toBeNull();
  expect(document.activeElement).toBe(canvas());
  expect(keys()).toEqual([]);
  press("Escape", { code: "Escape" });
  expect(keys(), "the next one is the page's").toEqual(["keyDown Escape", "keyUp Escape"]);
});
