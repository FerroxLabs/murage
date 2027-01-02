// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE15 (SWEEP-1210): "Move my bots" showed one fixed "That did not work. Try again." whatever the server said, and settled on
// "Your bots are here." when nothing moved. The card now shows the server's sentence and stays open when nothing moved.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FIRST_RUN_COPY } from "@/lib/first-run-copy";
import { FirstRunMoveGrokCard } from "./FirstRunMoveGrokCard";

const originalFetch = globalThis.fetch;
let root: Root, host: HTMLDivElement, posts: string[];
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function server(move: () => Response) {
  posts = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : String(input);
    if (path.includes("/api/desktop-secret")) return new Response("{}", { status: 404 });
    if (init?.method === "POST") posts.push(path);
    if (path === "/api/move-in/grok") return move();
    return json(200, { ok: true });
  }) as typeof fetch;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch; });

async function pressMove(): Promise<string> {
  await act(async () => root.render(<FirstRunMoveGrokCard settled={false} />));
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === FIRST_RUN_COPY.moveGrok.move)!;
  await act(async () => { button.click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host.querySelector("[role=alert]")?.textContent ?? "";
}

it("shows an uncounted offer and never starts another import on remount", async () => {
  server(() => json(200, { moved: ["Helper"], notes: [] }));
  await act(async () => root.render(<FirstRunMoveGrokCard settled={false} />));
  expect(host.textContent).toContain("Exports include skills and routines");
  expect(host.textContent).not.toMatch(/\d+ Bots?\b/);
  expect(host.textContent).toContain("Downloads");
  expect(posts).toEqual([]);
  expect(await pressMove()).toBe("");
  expect(posts).toEqual(["/api/move-in/grok", "/api/setup/card"]);
  await act(async () => root.render(<FirstRunMoveGrokCard settled />));
  expect(host.textContent).toContain("Helper");
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.render(null));
  await act(async () => root.render(<FirstRunMoveGrokCard settled />));
  expect(host.querySelector("button")).toBeNull();
  expect(posts).toEqual(["/api/move-in/grok", "/api/setup/card"]);
});

it("shows the server's sentence when the OS is still asking about Downloads", async () => {
  const sentence = "Your computer is still asking about the Downloads folder. Answer it, then try again.";
  server(() => json(503, { error: sentence }));
  expect(await pressMove()).toBe(sentence);
  expect(posts).not.toContain("/api/setup/card");
});

it("an answer that moved nothing does not settle the card as moved", async () => {
  server(() => json(200, { moved: [], notes: [] }));
  const alert = await pressMove();
  expect(posts, "the card was settled although nothing moved").not.toContain("/api/setup/card");
  expect(alert).toBe(FIRST_RUN_COPY.moveGrok.nothingMoved);
});

it("a partial move names the bots that moved, shows the sentence for the rest and keeps Move my bots", async () => {
  const sentence = "Murage could not move Fetcher. Try again; if it still does not move, check that export in your Downloads folder.";
  server(() => json(200, { moved: ["Helper"], notes: [], failed: sentence }));
  const alert = await pressMove();
  expect(posts, "the card was settled although one bot did not move").not.toContain("/api/setup/card");
  expect(alert).toBe(sentence);
  expect(host.textContent).toContain(`${FIRST_RUN_COPY.moveGrok.movedSome} Helper`);
  expect([...host.querySelectorAll("button")].some(b => b.textContent === FIRST_RUN_COPY.moveGrok.move)).toBe(true);
});

it("no answer at all shows the plain line, never a raw network error", async () => {
  server(() => { throw new TypeError("Failed to fetch"); });
  expect(await pressMove()).toBe(FIRST_RUN_COPY.moveGrok.failure);
});

it("Not now with no answer at all shows the plain line, never a raw network error (FABLE :21783 Medium 4)", async () => {
  server(() => json(200, {}));
  const settle = globalThis.fetch as ReturnType<typeof vi.fn>;
  const inner = settle.getMockImplementation()! as typeof fetch;
  settle.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes("/api/setup/card") ? Promise.reject(new TypeError("Failed to fetch")) : inner(input, init));
  await act(async () => root.render(<FirstRunMoveGrokCard settled={false} />));
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === FIRST_RUN_COPY.moveGrok.notNow)!;
  await act(async () => { button.click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(host.querySelector("[role=alert]")?.textContent ?? "").toBe(FIRST_RUN_COPY.moveGrok.failure);
});

it("offers the move without a count and reports the bots after one tap", async () => {
  server(() => json(200, { moved: ["Helper"], notes: [] }));
  await act(async () => root.render(<FirstRunMoveGrokCard settled={false} />));
  expect(host.textContent).toContain("Exports include skills and routines");
  expect(host.textContent).not.toMatch(/\d+ Bots?\b/);
  expect(host.textContent).toContain("Downloads");
  expect(posts).toEqual([]);
  expect(await pressMove()).toBe("");
  expect(posts).toEqual(["/api/move-in/grok", "/api/setup/card"]);
  await act(async () => root.render(<FirstRunMoveGrokCard settled />));
  expect(host.textContent).toContain("Helper");
  expect(host.querySelector("button")).toBeNull();
});

it("continues a held move without asking for a second tap", async () => {
  let first = true;
  server(() => {
    if (!first) return json(200, { moved: ["Helper"], notes: [] });
    first = false;
    return json(503, { pending: "held", error: "Still waiting for the folder." });
  });
  expect(await pressMove()).toBe("");
  expect(posts).toEqual(["/api/move-in/grok", "/api/move-in/grok", "/api/setup/card"]);
  const moves = vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/move-in/grok");
  expect(moves.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{}, { pending: "held" }]);
});
