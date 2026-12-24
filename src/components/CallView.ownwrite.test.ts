// @vitest-environment jsdom
// q1026-carried-b H58 (ledger LEDGER-1026 H58, class site pending-approval.ts openQuestions -> calls): a bot's request to change
// its own settings is answered only through the writer card (typed fields, Allow / Don't allow with its stateRevision). A call
// asked it aloud as a question ("<bot> asks: W-ABC123. The options are Allow, Don't allow."), and a spoken answer posts
// {behavior:'answer'} without stateRevision, which the server refuses (respondToOwnWriteCard). A call now leaves it on screen,
// as it already does for every other own-write path (isPendingApprovalMessage). Control row: a real question is still asked.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ said: [] as string[] }));
vi.mock("@/lib/tts", async (orig) => {
  const real = await orig<typeof import("@/lib/tts")>();
  const record = async (text: string) => { mocks.said.push(text); return true; };
  return {
    ...real,
    speaker: new Proxy(real.speaker, {
      get(target, key, receiver) {
        if (key === "speak" || key === "say") return record;
        if (key === "isSpeaking") return () => false;
        if (key === "stop") return () => {};
        if (key === "fetchClip") return async () => null;
        return Reflect.get(target, key, receiver);
      },
    }),
  };
});
vi.mock("@/state/store", async (orig) => {
  const real = await orig<typeof import("@/state/store")>();
  const state = { routines: [], config: {}, bots: [], groups: [] };
  return { ...real, useStore: () => ({ state, dispatch: () => {} }), useStreaming: () => ({ streaming: {} }) };
});

import { endCall, startCall } from "@/lib/call";
import { Call } from "./CallView";
import { GroupCall } from "./GroupCallView";

const ownWrite = () => ({
  id: "own-writer-card-hold-1", at: 1_000, role: "bot", kind: "options", from: { botId: "bot-1", name: "Fixture bot" },
  card: {
    kind: "own-write", requestId: "own-hold-1", title: "Review this change", subtitle: "W-ABC123", options: ["Allow", "Don't allow"],
    writer: { version: 1, holdId: "hold-1", stateRevision: 3, state: "waiting", tool: "update_bot", bodyHash: "h", ref: "W-ABC123",
      detail: JSON.stringify({ name: "Fixture helper", instructions: "Answer in short lines" }) },
  },
});
const question = () => ({
  id: "question-1", at: 1_000, role: "bot", kind: "options", from: { botId: "bot-1", name: "Fixture bot" },
  card: { requestId: "ask-1", title: "A question", subtitle: "Which colour should the chart use", options: ["Blue", "Green"] },
});
const bot = { id: "bot-1", name: "Fixture bot", threadId: "thread-1", messages: [] };

let root: Root, host: HTMLDivElement;
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const asked = () => mocks.said.filter(text => / asks: /.test(text));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.said = [];
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); endCall(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("a room call (GroupCall, GroupCallView.tsx questionIn)", () => {
  const mount = async (messages: unknown[]) => {
    startCall("group-1");
    const group = { id: "group-1", name: "Fixture room", threadId: "thread-1", messages, working: false, busyBotId: null, memberIds: ["bot-1"] };
    await act(async () => root.render(createElement(GroupCall, { group, members: [bot], collapsed: true } as never)));
    await settle();
  };

  it("control: a waiting question is asked aloud", async () => {
    await mount([question()]);
    expect(asked()).toEqual(["Fixture bot asks: Which colour should the chart use. The options are Blue, Green."]);
  });

  it("never asks a bot's own-settings request aloud as a question", async () => {
    await mount([ownWrite()]);
    expect(asked()).toEqual([]);
  });
});

describe("a bot call (Call, CallView.tsx question)", () => {
  const mount = async (messages: unknown[]) => {
    startCall("bot-1");
    await act(async () => root.render(createElement(Call, { bot: { ...bot, messages }, collapsed: true } as never)));
    await settle();
  };

  it("control: a waiting question is asked aloud", async () => {
    await mount([question()]);
    expect(asked()).toEqual(["Fixture bot asks: Which colour should the chart use. The options are Blue, Green."]);
  });

  it("never asks a bot's own-settings request aloud as a question", async () => {
    await mount([ownWrite()]);
    expect(asked()).toEqual([]);
  });
});
