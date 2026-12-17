// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { HelpersLine } from "@/components/HelpersLine";
import { pickSubtasks, type Subtask } from "@/lib/subtasks";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore, useStreamHelpers } from "./store";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

class Stream {
  static latest: Stream;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object, seq: number) {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId: `test:${seq}` });
  }
}

const a: Subtask = { id: "a", label: "Helper A", status: "running", startedAt: 1, toolCount: 0 };
const b: Subtask = { ...a, id: "b", label: "Helper B" };
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(50); });

function Rows() {
  const { state } = useStore();
  const { live } = useStreamHelpers();
  const tasks = [...state.bots, ...state.groups].flatMap(chat =>
    (chat.tasks ?? []).map(({ threadId, subtasks }) => ({ threadId, subtasks })));
  return tasks.map(task => h("section", { key: task.threadId, id: task.threadId },
    h(HelpersLine, { helpers: pickSubtasks(live[task.threadId], task.subtasks), defaultOpen: true })));
}

it("reattaches bot and room helpers, applies changes and keeps snapshot removals", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  const bot = { id: "bot", name: "Scout", threadId: "desk", tasks: [{ threadId: "desk", subtasks: [a, b] }] };
  const room = { id: "room", name: "Room", threadId: "channel", memberIds: ["bot"], tasks: [{ threadId: "channel", subtasks: [a, b] }] };
  let release!: () => void;
  let snapshot = { bots: [bot], groups: [room], helpersPosition: { stream: "test", seq: 4 } };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => String(input).includes("/api/bots?view=sidebar")
    ? new Promise<Response>(resolve => { release = () => resolve(Response.json(snapshot)); })
    : Promise.resolve(Response.json({})));
  mount(h(StoreProvider, null, h(Rows)));
  await flush();
  const stream = Stream.latest;
  const reconnect = async (seq: number) => {
    stream.send({ kind: "hello", resumed: false, cursor: `test:${seq}` }, seq);
    await flush();
  };
  const update = (threadId: string, seq: number, subtasks: Subtask[], change = false) => {
    stream.send({ kind: "runtime", event: { type: "turn.subtask", threadId, subtasks, subtaskChange: change } }, seq);
  };
  const rendered = (thread: string) => document.getElementById(thread)?.textContent;
  const stopped = { ...b, status: "stopped" as const, endedAt: 2, toolCount: 7 };
  await reconnect(1);
  release();
  await flush();
  expect(rendered("desk")).toContain("2 helpers working");
  expect(rendered("channel")).toContain("2 helpers working");
  let seq = 4;
  for (const thread of ["desk", "channel"]) {
    update(thread, ++seq, [stopped], true);
    await flush();
    expect(rendered(thread)).toContain("1 helper working");
    expect(rendered(thread)).toContain("Helper A");
    expect(rendered(thread)).toContain("stopped");
    expect(rendered(thread)).toContain("7 tools");
    update(thread, ++seq, [stopped]);
    await flush();
    expect(rendered(thread)).not.toContain("Helper A");
    update(thread, ++seq, [{ ...stopped, toolCount: 8 }], true);
    await flush();
    expect(rendered(thread)).not.toContain("Helper A");
    expect(rendered(thread)).toContain("8 tools");
  }
  snapshot = {
    bots: [{ ...bot, tasks: [{ threadId: "desk", subtasks: [] }] }],
    groups: [{ ...room, tasks: [{ threadId: "channel", subtasks: [] }] }],
    helpersPosition: { stream: "test", seq: 14 },
  };
  await reconnect(11);
  update("desk", 12, [a, b]);
  update("channel", 13, [a, b]);
  release();
  await flush();
  expect(rendered("desk")).toBe("");
  expect(rendered("channel")).toBe("");
});
