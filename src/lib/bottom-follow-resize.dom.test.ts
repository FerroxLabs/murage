// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The chat's pane changes size under a reader (a file opens beside it, the window gets shorter). jsdom has no layout, so the sizes are set
// by hand and the observer is called as the browser would call it.
import { createElement as h, useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { useBottomFollowResize } from "./bottom-follow";

let restore: () => void, seen: Set<Element>, resized: (...targets: Element[]) => void;
beforeEach(() => {
  restore = installDOMHarness(); seen = new Set();
  vi.stubGlobal("ResizeObserver", class {
    constructor(call: (entries: unknown[]) => void) {
      resized = (...targets) => { const hit = targets.filter(target => seen.has(target)); if (hit.length) call(hit.map(target => ({ target, contentRect: { width: target.clientWidth, height: target.clientHeight } }))); };
    }
    observe(target: Element) { seen.add(target); } unobserve() {} disconnect() { seen.clear(); }
  });
});
afterEach(() => { cleanup(); restore(); vi.unstubAllGlobals(); });

function pane(following: boolean) {
  const size = { width: 800, height: 500, content: 2_000, top: 1_500 };
  const Pane = () => {
    const scroller = useRef<HTMLDivElement>(null), rows = useRef<HTMLDivElement>(null), follow = useRef(following);
    const shape = (node: HTMLDivElement | null, height: () => number) => node && Object.defineProperties(node, {
      clientWidth: { configurable: true, get: () => size.width }, clientHeight: { configurable: true, get: height }, scrollHeight: { configurable: true, get: () => size.content },
      scrollTop: { configurable: true, get: () => size.top, set: (top: number) => { size.top = Math.max(0, Math.min(top, size.content - size.height)); } },
      scrollTo: { configurable: true, value: ({ top }: { top: number }) => { size.top = Math.max(0, Math.min(top, size.content - size.height)); } },
    });
    useBottomFollowResize(scroller, rows, follow, "thread");
    return h("div", { "data-pane": "", ref: (node: HTMLDivElement | null) => { scroller.current = node; shape(node, () => size.height); } },
      h("div", { "data-rows": "", ref: (node: HTMLDivElement | null) => { rows.current = node; shape(node, () => size.content); } }));
  };
  const { container } = mount(h(Pane));
  const scroller = container.querySelector("[data-pane]")!, rows = container.querySelector("[data-rows]")!;
  resized(scroller, rows); // an observer reports once when it starts
  return { size, scroller, rows, fromEnd: () => size.content - size.height - size.top, scroll: (top: number) => { size.top = top; scroller.dispatchEvent(new Event("scroll")); } };
}

it("a reader who let go of the end but is still there stays there when the pane narrows", () => {
  const view = pane(false);
  view.size.width = 500; view.size.content = 2_600; // the rows wrap into more lines
  resized(view.scroller, view.rows);
  expect(view.fromEnd()).toBe(0);
});
it("a shorter window keeps the newest lines in view for a reader at the end", () => {
  const view = pane(true);
  view.size.height = 300;
  resized(view.scroller);
  expect(view.fromEnd()).toBe(0);
});
it("a reader further up is not moved, by a pane that changes or by new rows", () => {
  const view = pane(false);
  view.scroll(700);
  view.size.width = 500; view.size.content = 2_600; resized(view.scroller, view.rows);
  view.size.content = 3_000; resized(view.rows);
  expect(view.size.top).toBe(700);
});
it("rows that arrived below a reader who let go are not jumped to by a later change of the pane", () => {
  const view = pane(false);
  view.size.content = 2_400; resized(view.rows);
  expect(view.size.top, "new rows alone move nobody").toBe(1_500);
  view.size.width = 500; view.size.content = 2_900; resized(view.scroller, view.rows);
  expect(view.size.top).toBe(1_500);
});
