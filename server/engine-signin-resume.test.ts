// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 U1. Owner: lane q1025-u-signin-resume. The store's own exactly-once rule; the route-level witness is engine-signin-resume-1025-api.test.ts.
import { describe, expect, it } from "vitest";
import { EngineSignInResume, SIGN_IN_RESUME_TTL_MS } from "./engine-signin-resume.ts";

const source = { instanceId: "e1", botId: "b1", threadId: "t1", messageId: "m1", target: "engine-model-folder" };
const stop = (store: EngineSignInResume, turnId: string, now = 1000) => { store.dispatched(turnId, source); store.observe({ type: "turn.completed", turnId, stopReason: "auth_required" }, now); };

describe("EngineSignInResume", () => {
  it("a stopped message is handed out once: a second take finds nothing", () => {
    const store = new EngineSignInResume();
    stop(store, "turn-1");
    expect(store.take("e1", 2000)).toEqual([{ ...source, at: 1000 }]);
    expect(store.take("e1", 2000)).toEqual([]);
  });
  it("the same message stopped twice is kept once", () => {
    const store = new EngineSignInResume();
    stop(store, "turn-1"); stop(store, "turn-2");
    expect(store.take("e1", 2000)).toHaveLength(1);
  });
  it("a sign-in stop heard before the turn's id was handed back is kept when the id arrives", () => {
    const store = new EngineSignInResume();
    store.observe({ type: "turn.completed", turnId: "turn-1", stopReason: "auth_required" }, 1000);
    store.dispatched("turn-1", source);
    expect(store.take("e1", 2000)).toEqual([{ ...source, at: 1000 }]);
  });
  it("a turn that finished well keeps nothing, and a message stopped long ago is not run", () => {
    const store = new EngineSignInResume();
    store.dispatched("turn-1", source);
    store.observe({ type: "turn.completed", turnId: "turn-1" });
    expect(store.take("e1")).toEqual([]);
    stop(store, "turn-2", 1000);
    expect(store.take("e1", 1000 + SIGN_IN_RESUME_TTL_MS + 1)).toEqual([]);
  });
  it("a turn that did work keeps nothing, whenever the work was heard; Murage's own chip is no work", () => {
    const work = { type: "item.started", itemType: "tool", origin: "engine" };
    const stopEvent = { type: "turn.completed", stopReason: "auth_required" };
    const run = (order: Array<"id" | "work" | "error" | "stop">, event: { type: string; [key: string]: unknown } = work) => {
      const store = new EngineSignInResume();
      for (const step of order) {
        if (step === "id") store.dispatched("turn-1", source);
        else store.observe({ ...(step === "work" ? event : step === "error" ? { type: "runtime.error", authRequired: true } : stopEvent), turnId: "turn-1" }, 1000);
      }
      return store.take("e1", 2000).length;
    };
    expect(run(["id", "work", "error", "stop"])).toBe(0);
    expect(run(["work", "stop", "id"])).toBe(0);
    expect(run(["work", "id", "stop"])).toBe(0);
    expect(run(["id", "error", "work", "stop"])).toBe(0);
    expect(run(["error", "work", "stop", "id"])).toBe(0);
    for (const event of [{ type: "item.completed", itemType: "assistant_text", origin: "engine" }, { type: "item.completed", itemType: "assistant_image" }, { type: "content.delta", streamKind: "assistant_text" }, { type: "turn.subtask" }]) expect(run(["id", "work", "stop"], event)).toBe(0);
    // 1.0.27 r2: a try is sent again only when it is proven to have done nothing, so everything else counts as something
    for (const event of [{ type: "item.completed", itemType: "tool", itemId: "never-started" }, { type: "runtime.error", workSeen: true }, { type: "thread.token-usage.updated", input: 1, output: 0 }, { type: "content.delta", streamKind: "reasoning_text" },
      { type: "request.opened" }, { type: "plan.updated" }, { type: "some.new.event" }]) for (const order of [["id", "work", "stop"], ["work", "stop", "id"], ["id", "error", "work", "stop"]] as const) expect(run([...order], event), event.type).toBe(0);
    for (const event of [{ ...work, origin: "murage" }, { type: "runtime.error" }, { type: "turn.started" }, { type: "session.started" }, { type: "engine.commands" }, { type: "thread.token-usage.updated", input: 0, output: 0 }, { type: "request.opened", folderTrust: { key: "k" } }])
      expect(run(["id", "work", "stop"], event), event.type).toBe(1);
  });
  it("a sign-in before the stopped turn ended hands its message out once, and work heard after that is told at the start", () => {
    for (const late of [false, true]) {
      const store = new EngineSignInResume();
      store.dispatched("turn-1", source);
      store.observe({ type: "runtime.error", authRequired: true, turnId: "turn-1" }, 1000);
      expect(store.take("e1", 2000)).toEqual([{ ...source, at: 1000 }]);
      if (late) store.observe({ type: "item.completed", itemType: "tool", itemId: "late", turnId: "turn-1" }, 2100);
      store.observe({ type: "turn.completed", stopReason: "auth_required", turnId: "turn-1" }, 2200);
      expect(store.take("e1", 2300)).toEqual([]);
      expect(store.workedSince(source.messageId)).toBe(late);
    }
  });
  it("Murage's own chip ends as it began, and a turn's end that reports used tokens is no empty try", () => {
    const end = (events: Array<{ type: string; [key: string]: unknown }>) => {
      const store = new EngineSignInResume();
      store.dispatched("turn-1", source);
      for (const event of events) store.observe({ ...event, turnId: "turn-1" }, 1000);
      return store.take("e1", 2000).length;
    };
    const chip = [{ type: "item.started", itemType: "tool", origin: "murage", itemId: "chip" }, { type: "item.completed", itemType: "tool", itemId: "chip" }];
    const stopped = { type: "turn.completed", stopReason: "auth_required" };
    expect(end([...chip, stopped])).toBe(1);
    expect(end([{ ...stopped, usage: { input: 0, output: 0 } }])).toBe(1);
    expect(end([{ ...stopped, usage: { input: 0, output: 4 } }])).toBe(0);
    expect(end([{ ...stopped, charge: 0.01 }])).toBe(0);
  });
});
