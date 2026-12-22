// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H36 (Sean 11-06: the Chief is pinned, deletable, and can be brought back). With no Chief left, Help shows
// "Add a Chief". On the base that button created a plain team member, so the workspace still had no Chief and Help kept
// asking. The real button drives the real store (StoreProvider's own dispatch, its create and its bot PATCH queue); only
// the network answers are a fixture. The new bot must be elected workspace Chief on the wire, through the same PATCH the
// role control sends; every other new-bot button still creates a plain bot.
import { act, createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../../testing/dom-harness";

const f = vi.hoisted(() => ({ dispatch: null as null | ((action: unknown) => void), state: null as unknown }));
vi.mock("../../state/store", async (original) => {
  const real = await original<typeof import("../../state/store")>();
  // The panel reads a workspace with no Chief; its dispatch is the real provider's.
  return { ...real, realUseStore: real.useStore, useStore: () => ({ state: f.state, dispatch: f.dispatch }), useStreaming: () => ({ streaming: {} }) };
});
vi.mock("../../state/turn-status", () => ({ useTurnLive: () => ({ ended: false }) }));
import * as storeModule from "../../state/store";
import HelpAsk from "./HelpAsk";

type Call = { method: string; path: string; body: Record<string, unknown> | null };
let calls: Call[] = [];
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const created = { id: "nb1", name: "Vega", threadId: "tnb1", messages: [], section: "", chiefOfStaff: false, individual: false };
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://murage.test").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : null;
    if (path.startsWith("/api/bots")) calls.push({ method, path, body });
    if (method === "POST" && path === "/api/bots") return Promise.resolve(json({ bot: created }));
    if (method === "PATCH" && path === "/api/bots/nb1") return Promise.resolve(json({ bot: { ...created, chiefOfStaff: body?.chiefOfStaff === true, ...(body?.chiefScope === "workspace" ? { chiefScope: "workspace" } : {}) } }));
    return Promise.resolve(json({}));
  }) as typeof fetch);
  const Probe = () => { f.dispatch = (storeModule as unknown as { realUseStore: typeof storeModule.useStore }).realUseStore().dispatch as (action: unknown) => void; return null; };
  renderToStaticMarkup(h(storeModule.StoreProvider, null, h(Probe)));
  f.state = { ...storeModule.initialState, config: { profile: { email: "owner" } }, bots: [{ id: "b1", name: "Nova", threadId: "t1", messages: [] }] };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function drain() { for (let i = 0; i < 10; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(2_000); }); }

it("H36: Help's Add a Chief creates a bot and elects it workspace Chief on the wire", async () => {
  mount(h(HelpAsk, { screenTitle: "Settings", onOpenChat: vi.fn() }));
  expect(document.body.textContent).toContain("Add a Chief to ask questions.");
  const add = [...document.querySelectorAll("button")].find((b) => b.textContent === "Add a Chief");
  expect(add, "Add a Chief button").toBeTruthy();
  act(() => add!.click());
  await drain();
  expect(calls[0]).toMatchObject({ method: "POST", path: "/api/bots" });
  const elect = calls.find((call) => call.method === "PATCH" && call.path === "/api/bots/nb1");
  expect(elect?.body).toMatchObject({ chiefOfStaff: true, chiefScope: "workspace", individual: false });
});

it("H36 pair: a plain new bot (no role asked) is never elected Chief", async () => {
  f.dispatch!({ type: "newBot" });
  await drain();
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/bots"]);
});
