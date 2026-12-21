// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted, the real Inbox: a learning suggestion's Not now that the server refused
// (409 "This suggestion changed elsewhere. Refresh and try again.", server/bot-suggestions-routes.ts:60) shows
// "That did not go through. Refresh the Inbox and try again." That line names a control that exists: the Inbox Refresh. Pressing
// it reads the Inbox again, the line goes, and Not now then goes through at the version the fresh read brought.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStoreIfAny: () => undefined }));
import { Inbox } from "./Inbox";

const LINE = "That did not go through. Refresh the Inbox and try again.";
const emptyPage = { items: [], total: 0, unread: 0, decisions: 0, questions: 0, page: 0, pageSize: 25 };
const suggestion = (version: number) => ({ botId: "dax", botName: "Dax", lessonId: "lesson-1", version, text: "Reply in short sentences", at: 1, kind: "lesson", lessonKind: "note" });
let root: Root, host: HTMLDivElement;
const settle = async () => { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const byText = (label: string) => [...document.querySelectorAll("button")].find(node => node.textContent?.trim() === label);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); api.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it("a refused Not now names the Inbox Refresh; Refresh reads again, clears the line, and Not now then goes through", async () => {
  let inboxReads = 0;
  const notNow: number[] = [];
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.startsWith("/api/inbox?")) { inboxReads += 1; return { ...emptyPage, learningSuggestions: [suggestion(inboxReads === 1 ? 1 : 2)] }; }
    if (path.endsWith("/not-now")) {
      const revision = (JSON.parse(init?.body ?? "{}") as { expectedRevision?: number }).expectedRevision ?? -1;
      notNow.push(revision);
      if (revision !== 2) throw Object.assign(new Error("This suggestion changed elsewhere. Refresh and try again."), { status: 409, body: { code: "REVISION_CONFLICT" } });
      return {};
    }
    return {};
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  // the suggestions are a lazy chunk: wait until it has loaded
  for (let tick = 0; tick < 200 && !byText("Not now"); tick += 1) await settle();
  await act(async () => { byText("Not now")!.click(); });
  await settle();
  expect(notNow).toEqual([1]);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(LINE);
  const refresh = byText("Refresh");
  expect(refresh, "the Inbox Refresh the line names").toBeDefined();
  const reads = inboxReads;
  await act(async () => { refresh!.click(); });
  for (let tick = 0; tick < 20 && inboxReads === reads; tick += 1) await settle();
  await settle();
  expect(inboxReads).toBe(reads + 1);
  expect(document.body.textContent).not.toContain(LINE);
  await act(async () => { byText("Not now")!.click(); });
  await settle();
  expect(notNow).toEqual([1, 2]);
});

it("a read that brings the same rows (the 5 s poll, or Refresh when nothing changed) leaves the line", async () => {
  let inboxReads = 0;
  api.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/inbox?")) { inboxReads += 1; return { ...emptyPage, learningSuggestions: [suggestion(1)] }; }
    if (path.endsWith("/not-now")) throw Object.assign(new Error("Could not reach Murage."), { status: 503 });
    return {};
  });
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  for (let tick = 0; tick < 200 && !byText("Not now"); tick += 1) await settle();
  await act(async () => { byText("Not now")!.click(); });
  await settle();
  const reads = inboxReads;
  await act(async () => { byText("Refresh")!.click(); });
  for (let tick = 0; tick < 20 && inboxReads === reads; tick += 1) await settle();
  await settle();
  expect(inboxReads).toBe(reads + 1);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(LINE);
});
