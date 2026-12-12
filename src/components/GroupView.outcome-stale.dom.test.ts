// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SE33 (outcomes-routes.ts:35) through the production parent: the real GroupView mounts the room's "Looks like this closed"
// question via useRoomOutcomes + OutcomesProvider + RoomProposedOutcome. A stale answer (409 REVISION_CONFLICT) whose re-read
// finds the question answered elsewhere must keep the "reloaded" line; a GroupView gate that unmounts the question once no
// proposal is left (the old `proposalBot &&` gate) would drop it. Same scenario as OutcomeMark.stale.dom.test.ts (room case).
//
// Mocks (boundaries only; OutcomeMark, outcomes.ts and GroupView are real):
//   @/state/store — api (network) and the useStore* hooks (no StoreProvider in jsdom); everything else in the module is real.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn(), state: null as any, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    api: fixture.api,
    useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
    useStoreActions: () => ({ dispatch: fixture.dispatch }),
    useStoreSelector: (select: (state: any) => unknown) => (typeof select === "function" ? select(fixture.state) : fixture.state),
    useStoreSnapshot: () => () => fixture.state,
    useStoreIfAny: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
    useStoreActionsIfAny: () => ({ dispatch: fixture.dispatch }),
  };
});

import { initialState, type Group } from "@/state/store";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { setMarkFailure } from "./OutcomeMark";
import { GroupView } from "./GroupView";

const CHANGED = "This changed elsewhere, so it was reloaded. Try again.";
const SERVER = "That mark changed elsewhere. Refresh and try again.";
const bot = { id: "bot-1", name: "Nova", threadId: "t-bot", modelSelection: { instanceId: "fixture", model: "fixture" } } as any;
const group: Group = { id: "room-1", threadId: "t-1", name: "Room", memberIds: ["bot-1"], defaultResponder: { kind: "mentions" },
  bulletin: "", unread: false, createdAt: 1, messages: [], busyBotId: null };
const row = (over: Record<string, unknown>) => ({ id: "o-1", botId: "bot-1", threadId: "t-1", messageId: "m-1", kind: "good", state: "confirmed", reason: null, value: null, currency: null, note: null, proposedBy: "owner", confirmedBy: "owner", createdAt: 1, expiresAt: null, revision: 1, ...over });
const asked = row({ id: "o-2", messageId: null, kind: "open", state: "proposed", proposedBy: "bot", confirmedBy: null });

// jsdom lacks layout APIs GroupView's scroll/dock effects call; inert stand-ins, restored after each test.
class InertObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
let clean: () => void;
beforeEach(() => {
  clean = installDOMHarness();
  vi.stubGlobal("ResizeObserver", InertObserver);
  vi.stubGlobal("IntersectionObserver", InertObserver);
  if (!window.matchMedia) vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollTo ??= function () {} as never;
  Element.prototype.scrollIntoView ??= function () {} as never;
  fixture.api.mockReset();
  fixture.state = { ...initialState, bots: [bot], groups: [group] };
  setMarkFailure("m-1", null); setMarkFailure("o-2", null);
});
afterEach(() => { clean(); vi.unstubAllGlobals(); });

function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

it("SE33 outcomes-routes.ts:35 GroupView: in a room, a question answered elsewhere keeps the reloaded line", async () => {
  let refused = false;
  let rereads = 0;
  fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (init?.method === "PATCH" && path.includes("/outcomes")) { refused = true; throw Object.assign(new Error(SERVER), { status: 409, body: { error: SERVER, code: "REVISION_CONFLICT", revision: 2, outcomes: [] } }); }
    if (path.startsWith("/api/bots/bot-1/outcomes?")) { if (refused) rereads += 1; return { outcomes: refused ? [] : [asked] }; }
    return {};
  });
  const view = mount(createElement(GroupView, { group }));
  await settle(); await settle();
  expect(view.container.textContent).toContain(en["outcome.word.good"]);
  await act(async () => { button(view.container, en["outcome.word.good"]).click(); });
  await settle(); await settle(); await settle();
  const text = view.container.textContent ?? "";
  expect(rereads).toBeGreaterThan(0);
  expect(text).not.toContain(SERVER);
  expect(text).toContain(CHANGED);
});
