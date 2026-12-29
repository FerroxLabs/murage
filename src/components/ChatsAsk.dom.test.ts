// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../../server/testing/raise-level.ts";
import { chatsGenHello } from "../lib/chats-gen";
import { StoreProvider } from "../state/store";
import { installDOMHarness, mount } from "../testing/dom-harness";
import { AllChatsPage } from "./AllChatsPage";
import HelpAsk from "./help/HelpAsk";

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

it.each(["Chats", "Help"])("%s Ask leaves the chief's question for the owner and runs separately", async surface => {
  const server = await launchVerificationServer(process.env);
  const restore = installDOMHarness();
  const transport = fetch;
  try {
    const base = server.info.url;
    const proof = await (await transport(base + "/api/desktop-secret")).json();
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await transport(base + path, { method, headers, body: JSON.stringify(body) });
      expect(response.ok, path).toBe(true);
      return { status: response.status, body: await response.json() };
    };
    const request = async (path: string, body?: object, method = body ? "POST" : "GET") => (await api(method, path, body)).body;
    const model = (await request("/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "verification").models.options[0].id;
    const { id, threadId } = (await request("/api/bots", { name: "Sable", modelSelection: { instanceId: "verification", model } })).bot;
    const path = `/api/bots/${id}`;
    await request(path, { chiefOfStaff: true, chiefScope: "workspace", computer: "off", browser: false, composio: false }, "PATCH");
    await raiseLevel(api, id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
    const say = (text: string) => request(path + "/messages", { threadId, text, sendId: crypto.randomUUID() });
    const messages = async () => (await request(`/api/threads/${threadId}/messages?limit=50`)).messages as { role: string; text?: string; card?: { questions?: unknown[] } }[];
    await say("__fixture_ask_user_question__");
    await expect.poll(async () => (await messages()).some(m => m.card?.questions), { timeout: 15000 }).toBe(true);
    expect((await say("1")).questionAnswered).toBe(true);

    // Point the browser at the fixture and observe the actual delivery acknowledgement.
    let receipt: { queued?: boolean; questionAnswered?: boolean } | undefined;
    vi.stubGlobal("EventSource", class { close() {} });
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input, base);
      const response = await transport(url, { ...init, headers: { ...init?.headers, ...headers } });
      if (url.pathname === path + "/messages" && init?.method === "POST") receipt = await response.clone().json();
      return response;
    });
    const chats = surface === "Chats";
    const gen = (await request("/api/chats")).gen;
    const view = mount(h(StoreProvider, null, chats ? h(AllChatsPage) : h(HelpAsk, { screenTitle: "Chats", onOpenChat: vi.fn() })));
    act(() => chatsGenHello(gen));
    const field = () => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(chats ? 'input[aria-label="Search all chats"]' : "textarea");
    const wait = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    await expect.poll(async () => { await wait(); return !!field(); }, { interval: 0 }).toBe(true);
    const input = field()!;
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, "orchard schedule");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const ask = () => chats ? [...document.querySelectorAll("button")].find(button => button.textContent === "Ask Sable to find it")
      : document.querySelector<HTMLButtonElement>('button[type="submit"]');
    await expect.poll(async () => { await wait(); return ask()?.disabled; }, { interval: 0 }).toBe(false);
    await act(async () => {
      ask()!.click();
      await expect.poll(() => receipt).toBeDefined();
    });
    view.unmount();
    const owner = await say("2");
    expect({ askAnswered: receipt?.questionAnswered, queued: receipt?.queued, ownerAnswered: owner.questionAnswered })
      .toEqual({ askAnswered: undefined, queued: true, ownerAnswered: true });
    await expect.poll(async () => (await messages()).map(m => m.text), { timeout: 15000 }).toContainEqual(expect.stringContaining('"Which sections should it include?"="Findings"'));
    await expect.poll(async () => (await messages()).filter(m => m.role === "user").map(m => m.text), { timeout: 15000 })
      .toContainEqual(chats ? "Find the chat about “orchard schedule”." : expect.stringContaining("orchard schedule"));
  } finally {
    restore();
    await server.close();
  }
}, 60000);
