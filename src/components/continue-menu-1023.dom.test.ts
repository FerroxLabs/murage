// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore, type Bot } from "../state/store";
import { TaskPicker } from "./TaskPicker";

let fixture: VerificationServer;
let restore: () => void;
const transport = globalThis.fetch;
beforeAll(async () => {
  restore = installDOMHarness();
  fixture = await launchVerificationServer(process.env);
}, 120_000);
afterAll(async () => { await fixture?.close(); restore?.(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const until = async (check: () => boolean) => {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > end) throw Error("Chat fixture did not settle");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  }
};
// F2 S1 (1.0.23): the owner's "Continue in a new chat" is reachable from the chat list. Clicking it goes through the real picker, store dispatch and the
// real server's POST /api/threads/:id/continue, and the bot lands on the new chat, which carries the "Continued from" row.
it("S1: Continue in a new chat from the chat list opens a new chat continued from the old one", async () => {
  const proof = await (await transport(new URL("/api/desktop-secret", fixture.info.url))).json();
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await transport(new URL(path, fixture.info.url), {
      method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return await response.json();
  };
  const created = (await request("POST", "/api/bots", { name: "Continue fixture" })).bot;
  const open = created.threadId;
  await request("PATCH", `/api/bots/${created.id}/tasks/${open}`, { title: "Old work" });

  // Adapt the browser transport only. The actual server streams its switch frame
  // and the actual StoreProvider admits both that frame and the continue answer.
  const sources: BrowserEvents[] = [];
  const frames: any[] = [];
  class BrowserEvents {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
    controller = new AbortController();
    constructor(url: string) { sources.push(this); void this.read(url); }
    async read(url: string) {
      try {
        const response = await transport(new URL(url, fixture.info.url), { signal: this.controller.signal });
        this.onopen?.();
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const id = block.split("\n").find(line => line.startsWith("id: "))?.slice(4) ?? "";
            for (const line of block.split("\n")) if (line.startsWith("data: ")) {
              const data = line.slice(6); frames.push(JSON.parse(data));
              this.onmessage?.({ data, lastEventId: id });
            }
          }
        }
      } catch (error) { if (!this.controller.signal.aborted) throw error; }
    }
    close() { this.controller.abort(); }
  }
  let current: Bot | undefined;
  const continues: Array<{ url: string; status: number; body: any }> = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? new URL(input, fixture.info.url) : input;
    const response = await transport(url, init);
    if (init?.method === "POST" && /\/continue$/.test(new URL(String(url)).pathname)) continues.push({ url: String(url), status: response.status, body: await response.clone().json() });
    return response;
  });
  vi.stubGlobal("EventSource", BrowserEvents);
  function Surface() {
    current = useStore().state.bots.find(bot => bot.id === created.id);
    return current ? h(TaskPicker, { bot: current }) : null;
  }
  try {
    const view = mount(h(StoreProvider, null, h(Surface)));
    await until(() => current?.threadId === open && frames.some(frame => frame.kind === "caught-up"));
    act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="Chat list"]')!.click());
    act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="Actions for Old work"]')!.click());
    const button = document.querySelector<HTMLButtonElement>('[aria-label="Continue Old work in a new chat"]');
    expect(button).not.toBeNull();
    act(() => button!.click());
    await until(() => continues.length === 1);
    expect(continues[0].status).toBe(200);
    const fresh = continues[0].body.threadId as string;
    expect(fresh).toMatch(/^cont-[0-9a-f]{24}$/);
    await until(() => current?.threadId === fresh);
    const saved = (await request("GET", "/api/bots?messages=0")).bots.find((bot: Bot) => bot.id === created.id);
    expect(saved.threadId).toBe(fresh);
    const lines = (await request("GET", `/api/threads/${fresh}/messages?limit=20`)).messages as any[];
    expect(lines.some(line => line.tool?.continuation === true && String(line.tool?.name).startsWith("Continued from Old work"))).toBe(true);
  } finally { cleanup(); sources.forEach(source => source.close()); }
}, 60_000);
