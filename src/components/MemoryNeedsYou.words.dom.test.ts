// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The older "Needs you" view (Settings): words typed over a waiting memory stay until the server has taken them, and a pin choice is sent with them.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkReloadedText, draftCases, tryDraftSave } from "@/testing/memory-drafts";

const server = vi.hoisted(() => ({ edit: (_body: any): any => null, sent: [] as any[], count: 1, item: {} as Record<string, unknown> }));
vi.mock("@/state/store", () => ({ api: async (_path: string, init: { body: string }) => {
  const body = JSON.parse(init.body);
  if (body.action === "waiting-list") return { items: [server.item], summary: { subjects: [{ kind: "bot", id: "sable", name: "Sable", waiting: server.count, later: 0, everyday: 0 }], total: 1, later: 0 } };
  if (body.action === "inspect") return { record: { ...server.item, state: "candidate" } };
  if (body.action === "review-edit") { server.sent.push(body); return server.edit(body); }
  return null;
} }));
import { MemoryNeedsYou } from "./MemoryNeedsYou";

let root: Root, host: HTMLElement;
const wait = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const press = async (label: string) => { await act(async () => [...host.querySelectorAll("button")].find(item => item.textContent === label)!.click()); await wait(); };
const type = async (value: string) => { const box = host.querySelector("textarea")!; await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value); box.dispatchEvent(new Event("input", { bubbles: true })); }); };
beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; server.sent = []; server.count = 1;
  server.item = { id: "a", version: 1, text: "Old", group: "one-by-one", rank: 1, reasons: [], origin: "owner-said", at: 1, later: false, scopeLabel: "Sable" };
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("a save that fails keeps the box and the words", async () => {
  server.edit = () => { throw Object.assign(new Error("x"), { status: 500 }); };
  await act(async () => root.render(createElement(MemoryNeedsYou, { subject: { kind: "bot", id: "sable", name: "Sable" } }))); await wait();
  await press("Edit"); await type("My better words"); await press("Save and keep");
  expect(host.querySelector("textarea")?.value).toBe("My better words");
});
it("an edit of a proposal for a pinned memory asks about the pin and sends the choice, with the typed words", async () => {
  server.item = { ...server.item, correction: { targetText: "Pinned", targetPinned: true } };
  server.edit = () => ({ result: { status: "kept", version: 2 } });
  await act(async () => root.render(createElement(MemoryNeedsYou, { subject: { kind: "bot", id: "sable", name: "Sable" } }))); await wait();
  await press("Edit"); await type("Newer"); await press("Save and keep"); await press("Remove the pin");
  expect(server.sent).toHaveLength(1); expect(server.sent[0]).toMatchObject({ text: "Newer", correctionPin: "unpin" });
});

it.each(["untouched", "typed", "conflict"])("R6 Needs you %s", async mode => {
  server.item.text = "Paper\nGreen ink";
  server.edit = () => {
    if (server.sent.length > 1) return { result: { status: "kept", version: 3 } };
    server.item = { ...server.item, version: 2, text: mode === "conflict" ? "Other words" : "Paper" };
    throw Object.assign(new Error("MEMORY_VERSION_CONFLICT"), { status: 409 });
  };
  await act(async () => root.render(createElement(MemoryNeedsYou, { subject: { kind: "bot", id: "sable", name: "Sable" } }))); await wait();
  await press("Edit");
  if (mode !== "untouched") await type(mode === "typed" ? "Notes\nGreen ink" : "Notes");
  await press("Save and keep");
  const expected = mode === "typed" ? "Notes\nGreen ink" : mode === "untouched" ? "Paper" : "Notes";
  expect(host.querySelector("textarea")?.value).toBe(expected);
  expect(host.textContent).toContain(String(server.item.text));
  if (mode !== "untouched") {
    expect(host.querySelector("textarea")?.readOnly).toBe(true);
    await press("Reload");
    expect(host.querySelector("textarea")?.value).toBe(server.item.text);
    await type("New notes");
  }
  await press("Save and keep");
  expect(server.sent[1]).toMatchObject({ version: 2, text: mode === "untouched" ? expected : "New notes" });
  expect(server.sent[1].actionId).not.toBe(server.sent[0].actionId);
});

it.each(draftCases)("R7 Needs you $path", async ({ original, draft, intermediate, current }) => {
  server.count = 4;
  server.item.text = original;
  server.edit = body => {
    if (body.version !== server.item.version) throw Object.assign(new Error("MEMORY_VERSION_CONFLICT"), { status: 409 });
    return { result: { status: "kept", version: body.version + 1 } };
  };
  await act(async () => root.render(createElement(MemoryNeedsYou, { subject: { kind: "bot", id: "sable", name: "Sable" } }))); await wait();
  await press("Review all 4"); await press("Edit"); await type(draft);
  if (intermediate) {
    server.item = { ...server.item, version: 2, text: intermediate };
    await press("Save and keep");
  }
  await press("Later 0");
  const version = intermediate ? 3 : 2;
  server.item = { ...server.item, version, text: current };
  await press("Waiting 4");
  await tryDraftSave(host, "Save and keep"); await wait();
  const box = () => host.querySelector("textarea");
  expect([server.sent.map(body => [body.version, body.text]), box()?.value, box()?.readOnly]).toEqual([[[1, draft]], draft, true]);
  expect(host.textContent).toContain("This changed while you were looking.");
  await press("Reload");
  expect([box()?.value, box()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(host, draft);
  await type("New notes"); await press("Save and keep");
  expect(server.sent[1]).toMatchObject({ version, text: "New notes" });
});
