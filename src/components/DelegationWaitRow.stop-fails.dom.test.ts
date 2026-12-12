// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// SR14 (SWEEP-bricking-1210): a hand-off's Stop whose request fails (server restarting, 409, 5xx) left a disabled "Stopping" button for good
// while the hand-off kept waiting. Driven through the real StoreProvider: the row is wired as ChatView and GroupView wire it (heldAction ->
// the store's stopDelegation effect -> POST /api/delegations/:id/stop over fetch), and only fetch is stubbed. The row is mounted exactly as
// ChatView and GroupView mount it (text and delegationId only): it sends its own Stop, so a caller has no Stop wiring of its own.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore } from "../state/store";
import { DelegationWaitRow } from "./DelegationWaitRow";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
class Stream { onopen = null; onmessage = null; close() {} }
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let stopStatus = 409;
const stops: string[] = [];

function Row() {
  const { dispatch } = useStore();
  // onStop is the wiring ChatView and GroupView passed before SR14 (ChatView.tsx:1392 at 4f7ef3666e), so the pre-fix row is driven exactly
  // as it shipped; the row now ignores it and sends its own Stop
  const props = { text: "Delegation to @Maple waiting", delegationId: "d1", onStop: () => dispatch({ type: "stopDelegation", delegationId: "d1" }) };
  return createElement(DelegationWaitRow, props as Parameters<typeof DelegationWaitRow>[0]);
}
const button = () => document.querySelector("[data-testid=delegation-wait] button") as HTMLButtonElement;

beforeEach(() => {
  stops.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/delegations/d1/stop")) {
      stops.push(url);
      return stopStatus === 200 ? Response.json({ ok: true }) : Response.json({ error: "The hand-off could not be stopped right now." }, { status: stopStatus });
    }
    return Response.json({ bots: [], groups: [] });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("a Stop the server refuses puts the button back, so the owner can press Stop again", async () => {
  stopStatus = 409;
  mount(createElement(StoreProvider, null, createElement(Row)));
  await flush(100);
  await act(async () => { button().click(); });
  await flush(2_000);
  expect(stops.length).toBeGreaterThan(0);
  expect(button().disabled, "Stop is usable again after the request failed").toBe(false);
  expect(button().textContent).toBe("Stop");
});

it("a Stop the server accepted stays Stopping until the server removes the row", async () => {
  stopStatus = 200;
  mount(createElement(StoreProvider, null, createElement(Row)));
  await flush(100);
  await act(async () => { button().click(); });
  await flush(2_000);
  expect(stops).toHaveLength(1);
  expect(button().disabled).toBe(true);
  expect(button().textContent).toBe("Stopping");
});
