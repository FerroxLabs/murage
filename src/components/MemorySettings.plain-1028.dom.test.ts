// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MEMFILESSMALL-1028 M1 (design memory-files-2 section 8): plain memories by default (the list asks without `view`), one control
// that sends today's request, and an empty plain list never silent about hidden working notes. Real MemorySettings; only the server's
// answers are fixtures: without `view` the route returns current plain memories, with view:"search" everything (server/memory/settings.ts list).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const row = (id: string, kind: string) => ({ id, version: 1, scopeId: "workspace", kind, text: `${id} text`, assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1, validTo: null });
const fake = vi.hoisted(() => ({ preparing: false, fail: [] as string[], held: {} as Record<string, Array<() => void>>, hold: [] as string[], plain: [] as unknown[], all: [] as unknown[], cursor: undefined as string | undefined, sent: [] as Array<Record<string, unknown>>, calls: [] as string[] }));
const status = { mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 1, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] } };
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    fake.calls.push(path);
    if (path.startsWith("/api/memory/action") && init?.method === "POST") {
      const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      if (body.action !== "list") return null;
      fake.sent.push(body);
      const mode = body.view ? "all" : "plain";
      const at = fake.hold.indexOf(mode);
      if (at >= 0) { fake.hold.splice(at, 1); await new Promise<void>(resolve => (fake.held[mode] ??= []).push(resolve)); }
      const failed = fake.fail.indexOf(mode);
      if (failed >= 0) { fake.fail.splice(failed, 1); throw new Error("fixture refusal"); }
      // server/memory/owner-list.ts, while the key table is filled: no rows, one line, for every caller without words to search.
      if (fake.preparing) return { records: [], scopeIds: null, preparing: true, searchNotice: "Your memories are being put in order after the update. Search works in the meantime." };
      return { records: body.view ? fake.all : fake.plain, scopeIds: null, ...(fake.cursor ? { nextCursor: fake.cursor } : {}) };
    }
    return path.startsWith("/api/memory/status") ? status : null;
  }),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLDivElement;
// The real gate (use-surface.ts, surface.ts): only the server's answer on /api/config is a fixture.
let config = { surface: "desktop", computer: true };
let MemorySettings: typeof import("./MemorySettings").MemorySettings;
beforeEach(async () => {
  vi.resetModules();
  config = { surface: "desktop", computer: true };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(config)));
  ({ MemorySettings } = await import("./MemorySettings"));
});
beforeEach(() => { Object.assign(fake, { preparing: false, fail: [], held: {}, hold: [], plain: [row("fact-one", "fact")], all: [row("fact-one", "fact"), row("note-one", "checkpoint")], cursor: undefined, sent: [], calls: [] }); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
async function open(props: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(MemorySettings, props)); });
  await wait(); await wait();
}
const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent === label);
const click = async (element: HTMLElement) => { await act(async () => element.click()); await wait(); };
const control = () => [...host.querySelectorAll("label")].find(item => item.textContent === "Everything, including working notes")?.querySelector<HTMLInputElement>('input[type="checkbox"]');
const ids = () => [...host.querySelectorAll("li[data-memory-id]")].map(item => item.getAttribute("data-memory-id"));
const showOptions = () => { const select = [...host.querySelectorAll("label")].find(item => item.firstChild?.textContent === "Show")!.querySelector("select")!; return [...select.options].map(option => `${option.value}:${option.textContent}`); };

describe("M1: plain memories by default", () => {
  it("asks without view, and the control sends today's request and back again", async () => {
    await open();
    expect(fake.sent).toEqual([{ action: "list" }]);
    expect(ids()).toEqual(["fact-one"]);
    expect(control()?.checked).toBe(false);
    await click(control()!);
    expect(fake.sent.at(-1)).toEqual({ action: "list", view: "search" });
    expect(ids()).toEqual(["fact-one", "note-one"]);
    await click(control()!);
    expect(fake.sent.at(-1)).toEqual({ action: "list" });
  });

  it.each([false, true])("paging and Refresh keep the chosen mode (everything: %s)", async (everything) => {
    fake.cursor = "next-page";
    await open({ botId: "bot-one" });
    if (everything) await click(control()!);
    const mode = everything ? { view: "search" } : {};
    await click(button("Next page")!);
    expect(fake.sent.at(-1)).toEqual({ action: "list", botId: "bot-one", cursor: "next-page", ...mode });
    await click(button("Reload this list")!);
    expect(fake.sent.at(-1)).toEqual({ action: "list", botId: "bot-one", ...mode });
  });

  it("says what Show holds: the plain list is current only, everything offers every state", async () => {
    await open();
    expect(showOptions()[0]).toBe(":Current");
    expect(showOptions().map(option => option.split(":")[0])).toEqual(["", "candidate", "archived", "superseded", "deleted"]);
    await click(control()!);
    expect(showOptions()[0]).toBe(":Everything");
    expect(showOptions().map(option => option.split(":")[0])).toEqual(["", "candidate", "active", "archived", "superseded", "deleted"]);
  });

  it("an empty plain list with hidden working notes says so, and Show lists them", async () => {
    fake.plain = []; fake.all = [row("note-one", "checkpoint")];
    await open({ botId: "bot-one" });
    expect(fake.sent).toEqual([{ action: "list", botId: "bot-one" }, { action: "list", botId: "bot-one", view: "search" }]);
    expect(host.textContent).toContain("Working notes hidden.");
    expect(host.textContent).not.toContain("No memories match these filters.");
    await click(button("Show")!);
    expect(ids()).toEqual(["note-one"]);
    expect(host.textContent).not.toContain("Working notes hidden.");
  });

  it("says nothing is in the list only when everything is empty too", async () => {
    fake.plain = []; fake.all = [];
    await open({ botId: "bot-one" });
    expect(host.textContent).toContain("Nothing is in this list yet.");
    expect(host.textContent).not.toContain("Working notes hidden.");
  });

  it("claims neither when only put-away or waiting memories are hidden, and still offers to show them", async () => {
    fake.plain = []; fake.all = [{ ...row("old-one", "fact"), state: "archived" }];
    await open({ botId: "bot-one" });
    expect(host.textContent).toContain("No memories match these filters.");
    expect(host.textContent).not.toContain("Nothing is in this list yet.");
    expect(host.textContent).not.toContain("Working notes hidden.");
    await click(button("Show")!);
    expect(ids()).toEqual(["old-one"]);
  });

  it("a search with no plain match offers to search everything with the same words", async () => {
    await open();
    fake.plain = [];
    const input = [...host.querySelectorAll("label")].find(item => item.textContent === "Search memory")!.querySelector("input")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "note"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { input.form!.requestSubmit(); }); await wait();
    expect(fake.sent.at(-1)).toEqual({ action: "list", query: "note" });
    await click(button("Search everything")!);
    expect(fake.sent.at(-1)).toEqual({ action: "list", query: "note", view: "search" });
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });
});

describe("M1: who sees it (design section 4) is unchanged", () => {
  // What the harness answers each caller: the computer and a Cloud owner's phone are the "desktop" surface, the others are "remote".
  it.each([["the computer", "desktop", true], ["a Cloud owner's paired phone", "desktop", false], ["a chat-only Cloud browser", "remote", false], ["a guest", "remote", false]])("%s gets what it got before", async (_caller, surface, computer) => {
    config = { surface: surface as string, computer: computer as boolean };
    const owner = surface === "desktop";
    await open({ botId: "bot-one" });
    expect(ids()).toEqual(owner ? ["fact-one"] : []);
    expect(Boolean(control())).toBe(owner);
    if (!owner) expect([fake.sent, fake.calls.filter(path => path.startsWith("/api/memory/status"))]).toEqual([[], []]);
  });
});

const NONE = "No memories match these filters.";
const PREPARING = "Your memories are being put in order after the update.";
const release = async (mode: string) => { await act(async () => { fake.held[mode]!.shift()!(); }); await wait(); await wait(); };

describe("a list that is not finished never says nothing matches", () => {
  it("a list still being prepared says so, on first open and with everything chosen", async () => {
    fake.preparing = true;
    await open({ botId: "bot-one" });
    expect(host.textContent).toContain(PREPARING);
    expect(host.textContent).not.toContain(NONE);
    await click(control()!);
    expect(host.textContent).toContain(PREPARING);
    expect(host.textContent).not.toContain(NONE);
  });

  it("a failed follow-up says it could not check, and Show still lists everything", async () => {
    fake.plain = []; fake.fail = ["all"];
    await open({ botId: "bot-one" });
    expect(host.textContent).toContain("Couldn't check whether working notes are hidden.");
    expect(host.textContent).not.toContain(NONE);
    await click(button("Show")!);
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });
});

describe("the checkbox and the rows agree", () => {
  it("a slow first answer does not replace a finished Everything", async () => {
    fake.hold = ["plain"];
    await open();
    await click(control()!);
    expect(ids()).toEqual(["fact-one", "note-one"]);
    await release("plain");
    expect(control()?.checked).toBe(true);
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });

  it("a reload from elsewhere, asked before Everything and answered after it, is dropped", async () => {
    await open({ botId: "bot-one", refreshToken: 0 });
    fake.hold = ["plain"];
    await act(async () => { root.render(createElement(MemorySettings, { botId: "bot-one", refreshToken: 1 })); });
    await click(control()!);
    await release("plain");
    expect(control()?.checked).toBe(true);
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });

  it("a reload from elsewhere while Everything is loading asks for everything", async () => {
    await open({ botId: "bot-one", refreshToken: 0 });
    fake.hold = ["all"];
    await click(control()!);
    await act(async () => { root.render(createElement(MemorySettings, { botId: "bot-one", refreshToken: 1 })); }); await wait();
    await release("all");
    expect(fake.sent.at(-1)).toEqual({ action: "list", botId: "bot-one", view: "search" });
    expect(control()?.checked).toBe(true);
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });

  it("Everything clears plain rows while its answer is pending", async () => {
    await open({ botId: "bot-one" });
    fake.hold = ["all"];
    await click(control()!);
    expect([ids(), host.textContent?.includes("Loading")]).toEqual([[], true]);
    await release("all");
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });

  it("a refused Everything leaves the checkbox as the rows are", async () => {
    await open({ botId: "bot-one" });
    fake.fail = ["all"];
    await click(control()!);
    expect(control()?.checked).toBe(false);
    expect(ids()).toEqual(["fact-one"]);
    await click(control()!);
    expect(control()?.checked).toBe(true);
    expect(ids()).toEqual(["fact-one", "note-one"]);
  });
});
