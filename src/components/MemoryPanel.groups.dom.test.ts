// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory panel M4 (design memory-files-2, 2.1): Pinned on top, then Today, This week, Older; pages that hold only pins. The real workspace pane.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => (globalThis as any).panelStore);
import { host, open, press, reset, row, rowIds, sent, server, settled, text, unmount } from "./memory-panel/panel-fixture";

beforeEach(() => { vi.resetModules(); reset(); });
afterEach(unmount);
const DAY = 86_400_000;
const pin = (id: string, over = {}) => row(id, { ownerPinned: true, createdAt: Date.now() - 40 * DAY, ...over });
const groups = () => [...host.querySelectorAll("h3")].map(item => item.textContent).filter(item => ["Pinned", "Today", "This week", "Older"].includes(item ?? ""));

it("asks for pinned ones first and follows a pin-only page to the rest, so the screen never stops at the pins", async () => {
  const pages: Record<string, unknown> = {
    "": { records: [pin("p1"), pin("p2")], nextCursor: "c1", scopeIds: null }, c1: { records: [pin("p3")], nextCursor: "c2", scopeIds: null },
    c2: { records: [row("now"), row("week", { createdAt: Date.now() - 3 * DAY }), row("old", { createdAt: Date.now() - 30 * DAY })], scopeIds: null },
  };
  server.on.list = body => body.kinds ? { records: [], scopeIds: null } : pages[String(body.cursor ?? "")];
  await open();
  expect(sent("list").filter(body => !body.kinds).map(body => [body.pinnedFirst, body.cursor ?? ""])).toEqual([[true, ""], [true, "c1"], [true, "c2"]]);
  expect(groups()).toEqual(["Pinned", "Today", "This week", "Older"]);
  expect(rowIds()).toEqual(["p1", "p2", "p3", "now", "week", "old"]);
  expect(text()).toContain("3 pinned");
});
it("the empty first page of a bot without pins is followed, never read as an empty memory", async () => {
  server.on.list = body => body.kinds ? { records: [], scopeIds: null } : body.cursor ? { records: [row("a")], scopeIds: null } : { records: [], nextCursor: "c1", scopeIds: null };
  await open();
  expect(rowIds()).toEqual(["a"]); expect(groups()).toEqual(["Today"]); expect(text()).not.toContain("hasn't kept");
});
it("more pins than the panel reads at once are not counted, and Show more goes on from there", async () => {
  server.on.list = body => { const at = Number(body.cursor ?? 0); return body.kinds ? { records: [], scopeIds: null } : at < 7 ? { records: [pin(`p${at}`)], nextCursor: String(at + 1), scopeIds: null } : { records: [row("rest")], scopeIds: null }; };
  await open();
  expect(rowIds()).toHaveLength(5); expect(text()).not.toMatch(/\d pinned/);
  await press("Show more"); await settled();
  expect(rowIds()).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6", "rest"]); expect(text()).toContain("7 pinned");
});
it("a search and All details stay one flat list and never ask for pinned first", async () => {
  server.on.list = () => ({ records: [pin("p"), row("a")], scopeIds: null });
  window.sessionStorage.setItem("murage-memory-all-details", "1");
  await open();
  expect(sent("list")[0]).toEqual({ action: "list", botId: "sable", view: "search" }); expect(groups()).toEqual([]);
});
