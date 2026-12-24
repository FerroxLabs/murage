// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// q1025-cloudcopy (MAIN-RULING 2026-12-06T17:52:12Z (1)): the one read-only-start notice, through the store's own event stream, says to press Fix it
// on the Murage Cloud page on a page a Cloud home served (its murage-home-id meta tag), and to restart Murage everywhere else.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { en } from "@/locales";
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
const notice = vi.fn(function () {});
const meta = document.createElement("meta");
meta.name = "murage-home-id"; meta.content = "fixture-home";
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("Notification", Object.assign(notice, { permission: "granted" }));
  vi.stubGlobal("fetch", async () => Response.json({ bots: [], groups: [] }));
});
afterEach(() => { cleanup(); meta.remove(); notice.mockClear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

for (const cloud of [false, true]) it(`the read-only-start notice on ${cloud ? "a Cloud home" : "the desktop"}`, async () => {
  if (cloud) document.head.append(meta);
  mount(createElement(StoreProvider));
  await flush(1500);
  const stream = Stream.latest;
  stream.send({ kind: "hello", resumed: false, cursor: "s:1" }, "s:1");
  stream.send({ kind: "notify", notification: { kind: "disk-low", id: "disk.read-only-start", title: "Murage", body: "server words" } }, "s:2");
  await flush(50);
  const bodies = notice.mock.calls.map(call => (call as unknown as [string, { body: string }])[1].body);
  expect(bodies).toEqual([cloud
    ? "Your disk is almost full. Chats are read-only. Free some space, then press Fix it on your Murage Cloud page."
    : en["ux.l2b.disk.readOnly"]]);
});
