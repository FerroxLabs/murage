// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted: the bot's Learning screen sends a write the harness refuses as stale
// (409 REVISION_CONFLICT, the routes' own bodies: "... changed elsewhere. Refresh and try again."). The screen has no
// Refresh, so it re-reads itself and says so; the next Try again then carries the new version. A re-read that fails
// makes no "reloaded" claim. One row per server site.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ dispatch: vi.fn() }) }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { LearningSettings } from "./LearningSettings";

const CHANGED = "This changed elsewhere, so it was reloaded. Try again.";
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); });
afterEach(() => clean());

const lesson = (version: number, text: string) => ({ id: "l-1", version, kind: "rule", text, origin: "typed", state: "active", createdAt: 1_700_000_000_000 });
const suggestion = (version: number, text: string) => ({ id: "s-1", version, kind: "lesson", text, origin: "feedback", state: "suggested", createdAt: 1_700_000_000_000 });
const conflict = (error: string, code = "REVISION_CONFLICT") => Object.assign(new Error(error), { status: 409, body: { error, code } });

// site, the write the owner makes, the route's 409 body (server file:line), how the owner makes it
const SITES = [
  { site: "bot-lessons-routes.ts:62 add", method: "POST", path: "/api/bots/bot-1/lessons", error: "Lessons changed elsewhere. Refresh and try again.",
    act: (root: HTMLElement) => {
      const field = root.querySelector<HTMLInputElement>("input[data-learning-focus=tell]")!;
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(field, "Keep replies short"); field.dispatchEvent(new Event("input", { bubbles: true }));
      field.form!.requestSubmit();
    } },
  { site: "bot-lessons-routes.ts:76 undo", method: "DELETE", path: "/api/bots/bot-1/lessons/l-1", error: "This lesson changed elsewhere. Refresh and try again.", act: (root: HTMLElement) => button(root, en["learningScreen.undo"]).click() },
  { site: "bot-suggestions-routes.ts:60 not-now", method: "POST", path: "/api/bots/bot-1/learning/suggestions/s-1/not-now", error: "This suggestion changed elsewhere. Refresh and try again.", act: (root: HTMLElement) => button(root, en["learningScreen.notNow"]).click() },
  { site: "procedure-landing.ts:479/:497 apply", method: "POST", path: "/api/bots/bot-1/learning/suggestions/s-1/apply", error: "This suggestion changed elsewhere. Refresh and try again.", act: (root: HTMLElement) => button(root, en["learningScreen.apply"]).click() },
] as const;

function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

/** The harness: v1 until the owner's write is refused, then the copy another device saved (v2). */
function harness(site: (typeof SITES)[number], rereadFails = false, code = "REVISION_CONFLICT") {
  let refused = false;
  const reads: string[] = [];
  api.mockImplementation(async (path: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    if (path === "/api/memory/action") return { events: [], nextCursor: null }; // the history read (learning-history)
    if (method !== "GET") {
      if (method === site.method && path === site.path) { refused = true; throw conflict(site.error, code); }
      throw new Error(`unexpected ${method} ${path}`);
    }
    reads.push(path);
    if (path === "/api/bots/bot-1/learning") return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path === "/api/bots/bot-1/lessons") {
      if (refused && rereadFails) throw Object.assign(new Error("offline"), { status: 503 });
      return { lessons: [refused ? lesson(2, "Answer in two lines") : lesson(1, "Answer briefly")], revision: refused ? 2 : 1 };
    }
    if (path === "/api/bots/bot-1/learning/suggestions") return { suggestions: [refused ? suggestion(2, "Sign emails as the team") : suggestion(1, "Sign emails with a name")] };
    return {};
  });
  return { reads };
}

async function openAndWrite(site: (typeof SITES)[number], rereadFails = false, code?: string) {
  const h = harness(site, rereadFails, code);
  const view = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Nova" } as never }));
  await settle(); await settle();
  expect(view.container.textContent).toContain("Answer briefly");
  const before = h.reads.filter(path => path === "/api/bots/bot-1/lessons").length;
  await act(async () => { site.act(view.container); });
  await settle(); await settle(); await settle();
  return { text: view.container.textContent ?? "", rereads: h.reads.filter(path => path === "/api/bots/bot-1/lessons").length - before };
}

it.each(SITES)("SE33 $site: a stale write re-reads the Learning screen and says so", async site => {
  const { text, rereads } = await openAndWrite(site);
  expect(rereads).toBeGreaterThan(0);
  expect(text).toContain("Answer in two lines");
  expect(text).toContain(CHANGED);
});

it("SE33 the reloaded line is the English pack's own", () => expect(en["learningScreen.error.changed"]).toBe(CHANGED));

it("SE33 a re-read that fails after the stale write makes no reloaded claim", async () => {
  const { text } = await openAndWrite(SITES[1], true);
  expect(text).not.toContain(CHANGED);
  expect(text).toContain(en["learningScreen.error.save"]);
});

// A 409 that is not a stale write (memory moved to the new store, memory held, a clash) is not "reloaded": Try again cannot help.
it.each([["bot-learning-api.ts:93 add", "MEMORY_MOVED_TO_CORE", 0], ["memory-gate.ts:50 apply", "MEMORY_HELD", 3], ["bot-lessons-routes.ts:87 undo", "CONFLICT", 1]] as const)("SE33 %s: a 409 %s that is not stale makes no reloaded claim", async (_site, code, row) => {
  const { text } = await openAndWrite(SITES[row], false, code);
  expect(text).not.toContain(CHANGED);
});

it("SE33 a re-read where only the history read fails makes no reloaded claim", async () => {
  const site = SITES[1];
  let refused = false;
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === site.method && path === site.path) { refused = true; throw conflict(site.error); }
    if (path === "/api/memory/action") { if (refused) throw Object.assign(new Error("offline"), { status: 503 }); return { events: [], nextCursor: null }; }
    if (method !== "GET") throw new Error(`unexpected ${method} ${path}`);
    if (path === "/api/bots/bot-1/learning") return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path === "/api/bots/bot-1/lessons") return { lessons: [refused ? lesson(2, "Answer in two lines") : lesson(1, "Answer briefly")], revision: refused ? 2 : 1 };
    return {};
  });
  const view = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Nova" } as never }));
  await settle(); await settle();
  await act(async () => { site.act(view.container); });
  await settle(); await settle(); await settle();
  expect(view.container.textContent).toContain("Answer in two lines");
  expect(view.container.textContent).not.toContain(CHANGED);
});
