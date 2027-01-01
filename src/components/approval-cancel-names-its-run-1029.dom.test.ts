// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// "Cancel turn" on a waiting card names the run that works in this chat now, in a bot's own chat and in a room, so a late press
// never ends the run after it (server/stop-names-its-turn-1028-api.test.ts holds the server's side).
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type Bot, type Group } from "../state/store";
import { Composer } from "./Composer";

const fixture = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn() }));
vi.mock("../state/store", async (original) => ({
  ...(await original<any>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: vi.fn(async () => ({})),
}));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); fixture.dispatch.mockClear(); });

const card = (run: number) => ({ id: `card-${run}`, role: "bot", kind: "options", at: run, from: { botId: "b", name: "Moss" },
  card: { title: "Approval", subtitle: "npm test", options: ["Allow", "Deny"], tool: "Bash", requestId: `ask-${run}` } });

async function cancel(chat: { bot?: Bot; group?: Group; members?: Bot[] }) {
  fixture.state = { ...initialState, bots: chat.bot ? [chat.bot] : chat.members, groups: chat.group ? [chat.group] : [], instances: [] };
  mount(h(Composer, chat));
  const button = () => [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Cancel turn");
  await vi.waitFor(async () => { await settle(); expect(button()).toBeDefined(); }, { timeout: 15_000 });
  fixture.dispatch.mockClear();
  await act(async () => button()!.click());
  const sent = fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type.startsWith("interrupt"));
  cleanup();
  return sent;
}

const bot = (run?: number) => ({ id: "b", name: "Moss", threadId: "t", busy: true, activity: "waiting-on-you", messages: [card(run ?? 1)], modelSelection: { instanceId: "i", model: "m" },
  // the bot's own start may be another chat's: the chat's row is the one that counts
  turnStartedAt: 99, tasks: [{ threadId: "t", title: "Plan", busy: true, turnStartedAt: run }] }) as unknown as Bot;
const room = (run?: number) => ({ id: "g", name: "Garden", threadId: "t", memberIds: ["b"], messages: [card(run ?? 1)], tasks: [], working: true,
  workingThreads: { t: { botId: "b", startedAt: run ?? null }, other: { botId: "b", startedAt: 99 } } }) as unknown as Group;

it.each([["a bot's chat", false], ["a room", true]])("in %s: run A's press names A, run B's press names B, an unknown run is stopped as before", async (_where, inRoom) => {
  for (const run of [11, 22, undefined]) {
    expect(await cancel(inRoom ? { group: room(run), members: [bot()] } : { bot: bot(run) })).toEqual([inRoom
      ? { type: "interruptGroup", groupId: "g", threadId: "t", turnStartedAt: run }
      : { type: "interrupt", botId: "b", threadId: "t", queueIds: [], turnStartedAt: run }]);
  }
}, 60_000);
