// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 U1. Owner: lane q1025-u-signin-resume. The store's own exactly-once rule; the route-level witness is engine-signin-resume-1025-api.test.ts.
import { describe, expect, it } from "vitest";
import { EngineSignInResume, SIGN_IN_RESUME_TTL_MS } from "./engine-signin-resume.ts";

const source = { instanceId: "e1", botId: "b1", threadId: "t1", messageId: "m1" };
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
});
