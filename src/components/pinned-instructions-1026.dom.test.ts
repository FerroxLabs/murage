// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// SE12 (MAIN-RULING :21880, ASTRA d54e82f7d9): the pinned instructions line in the room view saves like About: one save per channel
// at a time, never optimistic, and a refused text is never what the room shows. The shipped GroupView, inside the real StoreProvider,
// talks to a started server; the server's answers to the instruction saves are held back at the fetch transport and then let through
// in order, so two edits made one after the other are both unanswered at once (the server itself is not touched). Only the surface
// detector is fixed to "desktop"; the event stream is read with fetch (jsdom has no EventSource), frames as the server sends them.
// Owners: this witness, GroupView.tsx, channel-instructions.ts = lane q1026-fix-errors2; the server routes = their owners as before.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));

let fixture: VerificationServer, root: Root, host: HTMLElement, headers: Record<string, string>;
const realFetch = globalThis.fetch;
const streams: AbortController[] = [];
let roomId = "";
const held: Array<() => void> = [];
let instructionSaves = 0;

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
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
const call = async (method: string, path: string, body?: unknown) =>
  (await realFetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).json() as Promise<any>;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await realFetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FetchEventSource);
  // the transport: an instruction save to this room is sent to the server at once, its answer is held until the test lets it through
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? new URL(input, fixture.info.url) : input;
    const save = roomId && init?.method === "PATCH" && String(url).endsWith(`/api/groups/${roomId}`) && String(init.body ?? "").includes("\"bulletin\"");
    const answer = realFetch(url, init);
    if (!save) return answer;
    instructionSaves += 1;
    const response = await answer;
    await new Promise<void>(resolve => held.push(resolve));
    return response;
  });
  // jsdom lacks the layout APIs the room view calls while it mounts
  for (const name of ["ResizeObserver", "IntersectionObserver"]) if (!(name in globalThis)) vi.stubGlobal(name, class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  if (!window.matchMedia) vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
}, 120_000);
afterAll(async () => { await act(async () => root?.unmount()); for (const stream of streams) stream.abort(); await fixture?.close(); vi.unstubAllGlobals(); });

let room: { bulletin?: string } | undefined;
const pin = () => document.querySelector<HTMLButtonElement>('button[title="Channel instructions, shared with every bot here"]');
const field = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="Channel instructions."]');

/** A new plain room holding "Old rules", shown by the shipped GroupView in the real StoreProvider. */
async function openRoom(name: string) {
  const bot = (await call("POST", "/api/bots", { name: `${name} lead` })).bot;
  const created = await call("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "Old rules", defaultResponder: { kind: "everyone" } } });
  roomId = created.group.id as string;
  instructionSaves = 0;
  const { StoreProvider, useStore } = await import("@/state/store");
  const { GroupView } = await import("./GroupView");
  function FromStore() {
    const { state } = useStore();
    const group = state.groups.find(g => g.id === roomId);
    room = group;
    return group ? h(GroupView, { group }) : null;
  }
  if (root) await act(async () => root.unmount());
  host?.remove();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(h(StoreProvider, null, h(FromStore))));
  await until(() => pin()?.textContent?.includes("Old rules") ?? false, "the room shows its pinned instructions");
}

/** An edit as a person makes it: open the line, type, leave the field (blur saves). An editor that will not open takes no edit. */
async function edit(text: string) {
  await act(async () => { pin()?.click(); });
  const box = field();
  if (!box) return;
  act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { box.focus(); box.blur(); });
  await settle();
}

/** Waits up to `ms` for `check`; never throws, so the assertion after it is the one that fails. */
async function settled(check: () => boolean, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
}
const REFUSAL = "bulletin must be at most 12000 characters";

/** Two edits, the second made while the first save is unanswered; both texts are over the server's 12000-character limit, so every
 * save that reaches the server is refused with the server's own sentence. Then the answers come back in order. */
async function twoRefusedEdits() {
  await edit("A".repeat(12_001));
  await settled(() => instructionSaves > 0);
  const waiting = pin()?.disabled;
  await edit("B".repeat(12_001));
  const sent = instructionSaves;
  for (let released = 0; released < instructionSaves; released += 1) {
    await settled(() => held.length > 0);
    await act(async () => { held.shift()?.(); });
    await settle();
  }
  await settled(() => (document.body.textContent ?? "").includes(REFUSAL));
  return { sent, waiting };
}

it("pinned instructions: a second edit while the first save is unanswered sends no second save", async () => {
  await openRoom("Pinned room one");
  const { sent } = await twoRefusedEdits();
  expect(sent).toBe(1);
}, 90_000);

it("pinned instructions: two refused edits leave the room showing the text the server keeps, never a refused one", async () => {
  await openRoom("Pinned room two");
  await twoRefusedEdits();
  expect(room?.bulletin).toBe("Old rules");
  expect(pin()?.textContent).toContain("Old rules");
  // the refusal's reason is shown (the room view's banner: no About is open)
  expect(document.body.textContent).toContain(REFUSAL);
  // and an edit starts again from the text the server keeps, not the refused one
  await act(async () => { pin()?.click(); });
  expect(field()?.value).toBe("Old rules");
}, 90_000);

it("pinned instructions: while a save is unanswered the pinned line waits", async () => {
  await openRoom("Pinned room three");
  const { waiting } = await twoRefusedEdits();
  expect(waiting).toBe(true);
}, 90_000);
