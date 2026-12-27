// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// UI-10: 26 requests, page two holds the last one. Once it is answered, the other 25 are on screen, not an empty page with no way back.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Inbox } from "./Inbox";

const mocks = vi.hoisted(() => ({ api: vi.fn(), total: 26 }));
vi.mock("@/state/store", () => ({ api: mocks.api, useStoreIfAny: () => ({ state: { instances: [], bots: [], groups: [] }, dispatch: () => {} }) }));
const item = (n: number) => ({ id: `i${n}`, version: "1", kind: "routine", segment: "result", status: "completed", decision: false, toRead: false, title: `Report ${n}`, summary: "", sourceLabel: "Lead", at: 1_000 + n, read: true, snoozedUntil: null, duplicates: 1, clearable: true, link: { threadId: "t", messageId: `m${n}` } });
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label);
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.total = 26;
  mocks.api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/inbox/state" && init?.method === "POST") { mocks.total = 25; return { ok: true }; }
    if (!path.startsWith("/api/inbox?")) return {};
    const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
    const items = Array.from({ length: mocks.total }, (_, n) => item(n)).slice(page * 25, page * 25 + 25);
    return { items, total: mocks.total, unread: 0, decisions: 0, questions: 0, page, pageSize: 25, ...(items.length === 25 ? { next: "cursor" } : {}) };
  });
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(Inbox, { initialView: "results", onOpen: () => {}, onClose: () => {} } as never)));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it("goes back to the page before when the last row of page two is put away", async () => {
  await act(async () => button("Next")!.click());
  await settle();
  expect(document.body.textContent).toContain("Report 25");
  await act(async () => button("Clear")!.click());
  await settle();
  expect(document.body.textContent).toContain("Report 0");
  expect(document.body.textContent).toContain("Report 24");
});
