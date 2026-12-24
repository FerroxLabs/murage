// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// SE12 (MAIN-RULING :21880): an open project's instructions live in its brief only. The shipped About panel, inside the real
// StoreProvider, saves new instructions over HTTP to a started server; a later group frame of that room (the read mark's broadcast)
// arrives over the server's own event stream, and About still shows the saved text. Only the surface detector is fixed to "desktop";
// the event stream is read with fetch (jsdom has no EventSource), frames as the server sends them.
// Owners: this witness, ChannelDetailsPanel.tsx and the server frame = lane q1026-fix-errors2; project brief routes = q1026-proj-core.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));

let fixture: VerificationServer, root: Root, host: HTMLElement, headers: Record<string, string>;
const realFetch = globalThis.fetch;
const streams: AbortController[] = [];

/** EventSource over fetch: each `data:` block is one message, as the browser hands it to onmessage. */
class FetchEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  private controller = new AbortController();
  constructor(url: string) {
    streams.push(this.controller);
    void (async () => {
      try {
        const response = await realFetch(new URL(url, fixture.info.url), { headers: { accept: "text/event-stream" }, signal: this.controller.signal });
        if (!response.ok || !response.body) { this.onerror?.(); return; }
        this.onopen?.();
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
            const id = block.split("\n").find(line => line.startsWith("id:"))?.slice(3).trim();
            if (data) act(() => { this.onmessage?.({ data, ...(id ? { lastEventId: id } : {}) }); });
          }
        }
      } catch { if (!this.controller.signal.aborted) this.onerror?.(); }
    })();
  }
  close() { this.controller.abort(); }
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 20_000;
  while (!check()) { if (Date.now() > deadline) throw Error(`timed out: ${what} [${(document.body?.textContent ?? "").slice(0, 300)}]`); await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); }); }
}
const call = async (method: string, path: string, body?: unknown) =>
  (await realFetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).json() as Promise<any>;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await realFetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => realFetch(typeof input === "string" ? new URL(input, fixture.info.url) : input, init));
  vi.stubGlobal("EventSource", FetchEventSource);
}, 120_000);
afterAll(async () => { await act(async () => root?.unmount()); for (const stream of streams) stream.abort(); await fixture?.close(); vi.unstubAllGlobals(); });

it("About on an open project: after Save, a later group frame from the server still shows the saved instructions", async () => {
  const bot = (await call("POST", "/api/bots", { name: "About lead" })).bot;
  const created = await call("POST", "/api/groups", { name: "About room", memberIds: [bot.id], setup: { bulletin: "Old rules", defaultResponder: { kind: "everyone" } }, channelProject: { goal: "Ship the catalogue." } });
  const id = created.group.id as string;
  const { StoreProvider, useStore } = await import("@/state/store");
  const { ChannelDetailsPanel } = await import("./ChannelDetailsPanel");
  let held: { unread?: boolean; bulletin?: string } | undefined;
  function FromStore() {
    const { state } = useStore();
    const group = state.groups.find(g => g.id === id);
    held = group;
    return group ? h(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null } }) : null;
  }
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(h(StoreProvider, null, h(FromStore))));
  const field = () => document.querySelector<HTMLTextAreaElement>("#channel-details-instructions");
  await until(() => field()?.value === "Old rules", "About shows the room's instructions");
  act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field()!, "New rules"); field()!.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!.click(); });
  await until(() => document.body.textContent?.includes("Saved.") ?? false, "the save is answered");
  // a later frame of this room: the read mark changes, and the server broadcasts the room
  await call("POST", `/api/groups/${id}/read`, { unread: true });
  await until(() => held?.unread === true, "the read mark's group frame reaches the store");
  expect(field()!.value).toBe("New rules");
}, 60_000);
