// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// q1025 S6 W2 (SIMPLIFY row 23), through the production frame path: the live stream's `inbox.changed` frame is handled by
// StoreProvider's handleFrame (src/state/store.tsx:6782), and a busy server's `pollScale` in that frame must not slow the
// approvals list's safety-net poll. The frame is delivered over the stream the provider opened, not by calling the emitter.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { usePendingApprovals } from "../components/usePendingApprovals";
import { FALLBACK_POLL_MS } from "../lib/inbox-changed";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider } from "./store";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
class Stream {
  static latest: Stream;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object, lastEventId: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let reads = 0, owed = 1;
function Badge() { return createElement("span", { "data-testid": "badge" }, String(usePendingApprovals(true, true).decisions ?? "?")); }
const badge = () => document.querySelector("[data-testid=badge]")?.textContent;

beforeEach(() => {
  reads = 0; owed = 1;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/inbox")) { reads++; return Response.json({ items: [], total: owed, page: 0, pageSize: 1, unread: 0, approvals: owed, questions: 0, connections: 0, decisions: owed }); }
    return Response.json({ bots: [], groups: [] });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("S6-W2b: an inbox.changed frame carrying pollScale 8 re-reads at once and leaves the fallback poll at 60 s", async () => {
  mount(createElement(StoreProvider, null, createElement(Badge)));
  await flush(1500);
  const stream = Stream.latest;
  stream.onopen?.();
  stream.send({ kind: "hello", resumed: false, cursor: "s:1" }, "s:1");
  await flush(100);
  expect(badge()).toBe("1");

  // the server's meter is busy and an approval changed: the frame is the update
  owed = 2;
  stream.send({ kind: "inbox.changed", pollScale: 8 }, "s:2");
  await flush(100);
  expect(badge()).toBe("2");

  // a missed frame is caught by the safety net at its own pace, not eight times slower: the timer re-arms after each read,
  // so the second tick after the frame is the one that would wait 480 s if the frame's scale were kept
  owed = 3;
  let before = reads;
  await flush(FALLBACK_POLL_MS + 1_000);
  expect(reads).toBeGreaterThan(before);
  owed = 4;
  before = reads;
  await flush(FALLBACK_POLL_MS + 1_000);
  expect(reads).toBeGreaterThan(before); // base: the re-armed timer waits 8 x 60 s, so no second read
  expect(badge()).toBe("4");
});
