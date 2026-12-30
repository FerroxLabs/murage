// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// Read is what the person has in front of them: a switch that is answered late, after the chat was left, marks nothing.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { StoreProvider, useStore, type Action } from "./store";

let restore: () => void;
let dispatch: (action: Action) => void;
let state: ReturnType<typeof useStore>["state"];
let reads: string[];
let answers: Map<string, () => Promise<void>>;

class Stream {
  static latest: Stream;
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
}

const bot = {
  id: "moss", name: "Moss", threadId: "t-first", messages: [], modelSelection: { instanceId: "engine" },
  tasks: ["t-first", "t-second", "t-third"].map(threadId => ({ threadId, title: threadId, createdAt: 1 })),
};

beforeAll(() => {
  restore = installDOMHarness();
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  localStorage.clear(); reads = []; answers = new Map();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const switched = /\/api\/bots\/moss\/tasks\/([^/?]+)\?messages=/.exec(path);
    if (switched && init?.method === "POST") {
      const threadId = switched[1]!;
      return new Promise<Response>(resolve => answers.set(threadId, async () => {
        await act(async () => { resolve(Response.json({ bot: { ...bot, threadId } })); });
        await settle();
      }));
    }
    if (path.endsWith("/api/bots/moss/read")) reads.push((JSON.parse(String(init?.body)) as { threadId: string }).threadId);
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [bot], groups: [] });
    if (path.endsWith("/api/config")) return Response.json({ composio: {} });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    return Response.json({});
  });
});
afterEach(async () => { cleanup(); await settle(); vi.unstubAllGlobals(); });

function Probe() { ({ state, dispatch } = useStore()); return null; }
const send = async (action: Action) => { await act(async () => { dispatch(action); }); await settle(); };
async function start() {
  mount(h(StoreProvider, null, h(Probe))); await settle();
  await act(async () => {
    Stream.latest.onopen?.();
    Stream.latest.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" });
  });
  await vi.waitFor(() => expect(state.bots).toHaveLength(1));
  await send({ type: "select", id: "moss" });
}

it("marks the chat that was opened, when its answer comes", async () => {
  await start();
  await send({ type: "switchTask", botId: "moss", threadId: "t-second" });
  await answers.get("t-second")!();
  expect(reads).toEqual(["t-second"]);
});

it("an older switch answered after a newer one marks only the newer chat", async () => {
  await start();
  await send({ type: "switchTask", botId: "moss", threadId: "t-second" });
  await send({ type: "switchTask", botId: "moss", threadId: "t-third" });
  await answers.get("t-third")!();
  await answers.get("t-second")!();
  expect(reads).toEqual(["t-third"]);
});

it("a switch answered after a new conversation was started marks nothing", async () => {
  await start();
  await send({ type: "switchTask", botId: "moss", threadId: "t-second" });
  await send({ type: "newTask", botId: "moss" });
  await answers.get("t-second")!();
  expect(reads).toEqual([]);
});
