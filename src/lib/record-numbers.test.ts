// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { asAnswer, fromAnswer } from "@/state/answer-tag";
import { initialState, reducer, roomAnswer, type Group } from "@/state/store";

const room: Group = {
  id: "room", name: "Charts", threadId: "main", memberIds: ["a", "b"], defaultResponder: { kind: "everyone" },
  bulletin: "", createdAt: 1, unread: false, messages: [], recordEpoch: "run", recordSeq: 4,
};
const state = { ...initialState, streamEpoch: "run", groups: [room] };

describe("a room version belongs to a complete server reply", () => {
  it.each([true, false, undefined])("applies visibility %s together with the saved members and responder", hidden => {
    const saved = asAnswer({ ...room, hidden, recordSeq: 6, memberIds: ["b"], defaultResponder: { kind: "member" as const, botId: "b" } });
    const updated = reducer(state, roomAnswer(saved));
    const late = reducer(updated, roomAnswer(asAnswer({ ...room, recordSeq: 5 })));
    expect(late.groups[0]).toMatchObject({ hidden, recordSeq: 6, memberIds: ["b"], defaultResponder: saved.defaultResponder });
  });

  it("rejects a numbered fragment even when it names the open thread", () => {
    const fragment = asAnswer({ id: room.id, threadId: room.threadId, hidden: true, recordSeq: 7, recordEpoch: "run" });
    // @ts-expect-error A partial answer cannot advance the room clock.
    const rejected = reducer(state, { type: "groupPatched", origin: fromAnswer(fragment), group: fragment });
    expect(rejected.groups[0]).toEqual(room);
    expect(rejected.reconcileRequested).toBe(1);
  });

  it("never copies a version from a local edit or its rollback", () => {
    const fields = { section: "Studio", recordSeq: 9, recordEpoch: "other" };
    // @ts-expect-error A spread or a prebuilt patch cannot carry a version either.
    const changed = reducer(state, { type: "patchGroup", groupId: room.id, patch: fields });
    expect(changed.groups[0]).toEqual({ ...room, section: "Studio" });
    // @ts-expect-error A rollback is also a partial edit.
    const reverted = reducer(changed, { type: "groupPatchReverted", groupId: room.id, fields: { ...fields, section: undefined } });
    expect(reverted.groups[0]).toEqual(room);
  });

  it.each([{}, { recordSeq: "5", recordEpoch: "run" }, { recordSeq: 5 }, { recordEpoch: "run" }])("rejects an incomplete version %j in a numbered run", version => {
    const group = asAnswer({ ...room, recordSeq: undefined, recordEpoch: undefined, ...version, hidden: true });
    const rejected = reducer(state, roomAnswer(group as Group));
    expect(rejected.groups[0]).toEqual(room);
    expect(rejected.reconcileRequested).toBe(1);
  });
});
