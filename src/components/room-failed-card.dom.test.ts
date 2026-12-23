// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's failed turn in an ordinary room shows that bot's error card with the sign-in help and no "Send again to <bot>": a room never offers it,
// even for a stored row that names an owner message. The real GroupView on the real store; only the network answer is a fixture.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Action } from "@/state/store";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { RESEND_OFFER_LINE } from "../../shared/resend-offer";
import { GroupView } from "./GroupView";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const flush = async () => { for (let i = 0; i < 12; i += 1) await act(async () => { await Promise.resolve(); }); };

const member = (id: string, name: string) => ({ id, name, threadId: `t-${id}`, messages: [], modelSelection: { instanceId: "fixture", model: "fixture" } });
const bots = [member("bot-1", "Nova"), member("bot-2", "Juno")];
const asked = { id: "m-1", role: "user", kind: "text", text: "Plan the weekend", origin: "desktop", at: 1 };
const failed = (id: string, botId: string, name: string, at: number, providerError: Record<string, unknown> = { provider: "openai", httpStatus: 503 }) =>
  ({ id, role: "bot", kind: "activity", from: { botId, name }, resendOf: { messageId: "m-1", threadId: "t-1", botId }, tool: { name: "error: the turn failed", providerError }, at });
const nova = failed("0b9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10", "bot-1", "Nova", 2);
const juno = failed("1c9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a11", "bot-2", "Juno", 3);

class InertObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
let clean: () => void;
let posts: Array<{ sendId: string; text: string; responderId?: string }>;
let dispatch: (action: Action) => void;
let errors: string[];
let container: HTMLElement;
const userAgent = navigator.userAgent;
const asUserAgent = (value: string) => Object.defineProperty(navigator, "userAgent", { value, configurable: true });

function Room() {
  const store = useStore();
  dispatch = store.dispatch;
  if (store.state.error) errors.push(store.state.error);
  const group = store.state.groups.find((g) => g.id === "room-1");
  return group ? createElement(GroupView, { group }) : null;
}
const show = async (messages: unknown[], over: Record<string, unknown> = {}) => {
  const group = { id: "room-1", threadId: "t-1", name: "Room", memberIds: ["bot-1", "bot-2"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages, busyBotId: null, ...over };
  await act(async () => { dispatch({ type: "hydrate", source: "http", sentAt: Date.now(), expired: false, bots, groups: [group], computerControl: {} } as unknown as Action); });
  await flush();
};
const row = (id: string) => container.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
const sendAgain = (name: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent?.includes(`Send again to ${name}`));
const links = (id: string) => [...row(id).querySelectorAll("a")].map((a) => a.href);

beforeEach(async () => {
  clean = installDOMHarness();
  localStorage.clear();
  posts = []; errors = [];
  vi.stubGlobal("ResizeObserver", InertObserver);
  vi.stubGlobal("IntersectionObserver", InertObserver);
  if (!window.matchMedia) vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView ??= function () {} as never;
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    // A room send that never answers: the weak-signal case.
    if (String(input).endsWith("/api/groups/room-1/messages") && init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return new Promise<Response>(() => {}); }
    return Promise.resolve(json({}));
  }) as typeof fetch);
  container = mount(createElement(StoreProvider, null, createElement(Room))).container;
  await flush();
});
afterEach(() => { clean(); asUserAgent(userAgent); vi.unstubAllGlobals(); localStorage.clear(); });

describe("a failed bot's card in an ordinary room", () => {
  it("a stored member note names the owner's message but shows one notice without a button", async () => {
    await show([asked, { ...nova, memoryNote: "resend", tool: { name: RESEND_OFFER_LINE, ok: true } }]);
    const note = row(nova.id);
    expect(note.querySelectorAll('[data-testid="resend-note"]')).toHaveLength(1);
    expect(note.querySelector("button")).toBeNull();
    expect(note.textContent).not.toContain("Send again");
    expect(posts).toEqual([]);
  });

  it("two bots fail in one room: each has its own card and neither offers Send again, even for a row that names the owner's message", async () => {
    await show([asked, nova, juno]);
    expect(sendAgain("Nova")).toHaveLength(0);
    expect(sendAgain("Juno")).toHaveLength(0);
    expect(row(nova.id).querySelector('[role="alert"]')).not.toBeNull();
    expect(row(juno.id).querySelector('[role="alert"]')).not.toBeNull();
    expect(row(nova.id).querySelector('[data-testid="murage-row"]')).toBeNull();
    expect(posts).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a row that names no owner message gets the same card", async () => {
    const { resendOf: _none, ...unasked } = nova;
    await show([asked, unasked]);
    expect(sendAgain("Nova")).toHaveLength(0);
    expect(row(nova.id).querySelector('[role="alert"]')).not.toBeNull();
  });

  it("out of credit: the store app shows no link at all on the card; a browser does (H116)", async () => {
    const broke = failed("2d9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a12", "bot-1", "Nova", 2, { provider: "flux-router", httpStatus: 402, kind: "credits" });
    await show([asked, broke]);
    expect(links(broke.id).some((href) => href.includes("fluxrouter.ai"))).toBe(true); // control: the link exists where it may
    asUserAgent(`${userAgent} MurageApp/1.0.1`);
    await show([asked, { ...broke, at: 5 }]);
    expect(sendAgain("Nova")).toHaveLength(0);
    expect(links(broke.id)).toEqual([]);
  });

  it("a project room keeps the plain Murage row", async () => {
    await show([asked, nova], { channelProject: { goal: "Launch", leadBotId: "bot-1" } });
    expect(sendAgain("Nova")).toHaveLength(0);
    expect(row(nova.id).querySelector('[data-testid="murage-row"]')).not.toBeNull();
  });
});
