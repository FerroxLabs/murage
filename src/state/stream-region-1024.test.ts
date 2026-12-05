// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-s-display (DEEPDIVE-display row 5). Owner: lane q1024-s-display owns these witnesses and the change to createStreamDeltaBuffer
// (store.tsx). The owner's live bubble paints what the server sent: no client-side count caps and no "suppressed forever" latch.
import { describe, expect, it } from "vitest";
import { createStreamDeltaBuffer } from "./store";

const collect = () => {
  const text = new Map<string, string>();
  const buffer = createStreamDeltaBuffer(entries => { for (const [thread, delta] of entries) text.set(thread, (delta.replaceText ? "" : text.get(thread) ?? "") + delta.text); });
  return { text, buffer };
};

describe("q1024-s-display (5) the live bubble of the owner's own chat", () => {
  it("LB-REGIONS a thread with more than 64 regions keeps updating (base: regions past the 64th were dropped)", () => {
    const { text, buffer } = collect();
    for (let i = 0; i < 70; i++) buffer.push("t1", "assistant_text", `part${i} `, { regionId: `r${i}`, itemRevision: 1, speechDisposition: "append" });
    buffer.flush(); buffer.dispose();
    expect(text.get("t1")).toContain("part69 ");
    expect(text.get("t1")!.split(" ").filter(Boolean)).toHaveLength(70);
  });

  it("LB-THREADS more than 512 threads each get their live text (base: the 513th thread painted nothing)", () => {
    const { text, buffer } = collect();
    for (let i = 0; i < 520; i++) buffer.push(`thread-${i}`, "assistant_text", "hello", { regionId: "r1", itemRevision: 1, speechDisposition: "append" });
    buffer.flush(); buffer.dispose();
    expect([text.size, text.get("thread-519")]).toEqual([520, "hello"]);
  });

  it("LB-RESTORE a region the server marked, then re-sent with a newer snapshot, shows the newer snapshot (base: latched blank)", () => {
    const { text, buffer } = collect();
    buffer.push("t1", "assistant_text", "«redacted»", { regionId: "r1", itemRevision: 1, speechDisposition: "none", op: "replace" });
    buffer.flush();
    buffer.push("t1", "assistant_text", "the real words", { regionId: "r1", itemRevision: 2, speechDisposition: "none", op: "replace" });
    buffer.flush(); buffer.dispose();
    expect(text.get("t1")).toBe("the real words");
  });
});
