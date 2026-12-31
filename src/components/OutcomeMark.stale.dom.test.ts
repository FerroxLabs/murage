// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted: a mark under a reply and the bot's "Looks like this closed" question, through the
// chat's own hook (useThreadOutcomes) and components. A change the harness refuses as stale (server/memory/outcomes-routes.ts:35,
// 409 REVISION_CONFLICT "That mark changed elsewhere. Refresh and try again.") re-reads the marks and says so; the chat has no
// Refresh, so those words never show. A re-read that fails makes no "reloaded" claim.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { useRoomOutcomes, useThreadOutcomes } from "@/lib/outcomes";
import { MessageOutcome, OutcomeRailButtons, OutcomesProvider, ProposedOutcomeCard, RoomProposedOutcome, setMarkFailure } from "./OutcomeMark";

const CHANGED = "This changed elsewhere, so it was reloaded. Try again.";
const SERVER = "That mark changed elsewhere. Refresh and try again.";
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); setMarkFailure("m-1", null); });
afterEach(() => clean());

const row = (over: Record<string, unknown>) => ({ id: "o-1", botId: "bot-1", threadId: "t-1", messageId: "m-1", kind: "good", state: "confirmed", reason: null, value: null, currency: null, note: null, proposedBy: "owner", confirmedBy: "owner", createdAt: 1, expiresAt: null, revision: 1, ...over });

function Chat() {
  const outcomes = useThreadOutcomes("bot-1", "t-1", false);
  return createElement(OutcomesProvider, { value: outcomes, children: [
    createElement(OutcomeRailButtons, { key: "rating", bot: { name: "Nova" }, messageId: "m-1", message: { role: "bot", kind: "text", text: "Done" } }),
    createElement(MessageOutcome, { key: "mark", messageId: "m-1" }), createElement(ProposedOutcomeCard, { key: "ask", bot: { name: "Nova" } })] });
}

function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

const SITES = [
  { site: "Undo a mark", before: [row({})], after: [row({ kind: "bad", revision: 2 })], shows: en["outcome.marked.bad"],
    act: async (root: HTMLElement) => { button(root, en["outcome.undo"]).click(); } },
  { site: "Save details", before: [row({})], after: [row({ reason: "Paid on the call", revision: 2 })], shows: "Paid on the call",
    act: async (root: HTMLElement) => { button(root, en["outcome.addDetails"]).click(); await settle(); button(root, en["outcome.save"]).click(); } },
  { site: "Answer the bot's question", before: [row({ id: "o-2", messageId: null, kind: "open", state: "proposed", proposedBy: "bot", confirmedBy: null })],
    after: [row({ id: "o-2", messageId: null, kind: "open", state: "proposed", proposedBy: "bot", confirmedBy: null, note: "Asked again after the invoice", revision: 2 })], shows: "Asked again after the invoice",
    act: async (root: HTMLElement) => { button(root, en["outcome.word.good"]).click(); } },
] as const;

async function changeStale(site: (typeof SITES)[number], rereadFails = false) {
  let refused = false;
  let rereads = 0;
  api.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (init?.method === "PATCH") {
      refused = true;
      throw Object.assign(new Error(SERVER), { status: 409, body: { error: SERVER, code: "REVISION_CONFLICT", revision: 2, outcomes: site.after } });
    }
    if (path.startsWith("/api/bots/bot-1/outcomes?")) {
      if (!refused) return { outcomes: site.before };
      rereads += 1;
      if (rereadFails) throw Object.assign(new Error("offline"), { status: 503 });
      return { outcomes: site.after };
    }
    throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
  });
  const view = mount(createElement(Chat));
  await settle(); await settle();
  await act(async () => { await site.act(view.container); });
  await settle(); await settle(); await settle();
  return { text: view.container.textContent ?? "", rereads };
}

it.each(SITES)("SE33 outcomes-routes.ts:35 $site: a stale change re-reads the marks and says so, never Refresh", async site => {
  const { text, rereads } = await changeStale(site);
  expect(text).not.toContain(SERVER);
  expect(rereads).toBeGreaterThan(0);
  expect(text).toContain(site.shows);
  expect(text).toContain(CHANGED);
});

it("SE33 outcomes-routes.ts:35 a re-read that fails after the stale change makes no reloaded claim", async () => {
  const { text } = await changeStale(SITES[0], true);
  expect(text).not.toContain(SERVER);
  expect(text).not.toContain(CHANGED);
  expect(text).toContain(en["outcome.failed"]);
});

// Astra 551755df5b High: the re-read takes the mark or the question away (undone or answered elsewhere); the line must not go with it.
it.each([
  ["Undo a mark that was undone elsewhere", { ...SITES[0], after: [] }],
  ["Save details on a mark that was undone elsewhere", { ...SITES[1], after: [] }],
  ["Answer a question answered elsewhere", { ...SITES[2], after: [] }],
] as const)("SE33 outcomes-routes.ts:35 %s: the reloaded line stays", async (_name, site) => {
  const { text, rereads } = await changeStale(site as never);
  expect(rereads).toBeGreaterThan(0);
  expect(text).not.toContain(SERVER);
  expect(text).toContain(CHANGED);
});

// Astra d03327364b High: in a room GroupView draws the question through RoomProposedOutcome (GroupView.tsx), which must stay mounted.
function Room() {
  const outcomes = useRoomOutcomes(["bot-1"], "t-1", false);
  return createElement(OutcomesProvider, { value: outcomes, children: createElement(RoomProposedOutcome, { members: [{ id: "bot-1", name: "Nova" }] }) });
}
it("SE33 outcomes-routes.ts:35 in a room, a question answered elsewhere keeps the reloaded line", async () => {
  const site = { ...SITES[2], after: [] };
  let refused = false;
  api.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (init?.method === "PATCH") { refused = true; throw Object.assign(new Error(SERVER), { status: 409, body: { error: SERVER, code: "REVISION_CONFLICT", revision: 2, outcomes: [] } }); }
    if (path.startsWith("/api/bots/bot-1/outcomes?")) return { outcomes: refused ? site.after : site.before };
    throw new Error(`unexpected ${path}`);
  });
  const view = mount(createElement(Room));
  await settle(); await settle();
  await act(async () => { await site.act(view.container); });
  await settle(); await settle(); await settle();
  const text = view.container.textContent ?? "";
  expect(text).not.toContain(SERVER);
  expect(text).toContain(CHANGED);
});

it.each([["Good reply", "good"], ["Bad reply", "bad"]])("%s toggles its mark off on a second press", async (label, kind) => {
  api.mockResolvedValueOnce({ outcomes: [] }).mockResolvedValue({ outcome: row({ kind }) });
  const { container } = mount(createElement(Chat));
  await settle();
  const control = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  expect(control.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { control.click(); });
  expect(control.getAttribute("aria-pressed")).toBe("true");
  expect(JSON.parse(api.mock.calls.at(-1)![1].body)).toMatchObject({ kind, messageId: "m-1" });
  await act(async () => { control.click(); });
  expect(JSON.parse(api.mock.calls.at(-1)![1].body)).toMatchObject({ revoke: true });
  expect(control.getAttribute("aria-pressed")).toBe("false");
});
