// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 F5 (MAIN r182(2), arb-withheldc-r2 RULING R1-R3). Owners: lane q1026-withheldd owns this guard and room-transcript.ts
// ownerSendsOnTheirWay. The route witnesses are cardanswer-withheldd-1026-api.test.ts; this file holds the states no route can place
// on demand (a stored note on the line a turn is delivering, a binding of another generation, a sealed binding), on the real send store
// (SendAttemptStore create, link, bind, seal) and the real owner-audience builders, with memory active and paused.
// R1 is keyed to the turn's own binding: only that line loses the send-state reason, and it still passes the stored note.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { appendMessage, updateMessage } from "./message-db.ts";
import { roomTranscriptForTurn, roomTranscriptWithoutMemory, type OwnerSendBinding } from "./room-transcript.ts";
import { SEND_ATTEMPT_SCHEMA_SQL, SendAttemptStore } from "./send-attempt-state.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const ROOM = "closing-chat";
const WORDS = "Yes, create it";
const roster: MemoryRoster = {
  bots: [{ id: "finch", threadId: "finch-direct", section: "Dev Shop" }, { id: "dax", threadId: "dax-direct", section: "Operations" }],
  groups: [{ id: "closing", threadId: ROOM, memberIds: ["finch", "dax"] }],
};
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database().exec(SEND_ATTEMPT_SCHEMA_SQL); });
afterEach(() => { closeDatabase(); });

function access(botId: string) {
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities(); registry.begin(botId, ROOM, "g");
  const token = registry.mint({ botId, threadId: ROOM, generation: "g", depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
}

/** A room with a bot line and the owner's card answer, whose send the turn of generation `gen-own` has bound (starting, not submitted). */
function deliveringRoom() {
  const ask: Message = { id: "ask-line", at: 1, role: "bot", kind: "text", text: "Shall I create it?", parentId: null, botId: "finch" } as Message;
  const answer: Message = { id: "answer-line", at: 2, role: "user", kind: "text", text: WORDS, parentId: null, sendId: "ask-card" } as Message;
  appendMessage(ROOM, ask); appendMessage(ROOM, answer);
  const sends = new SendAttemptStore(database());
  const attempt = sends.create({ ownerId: "closing", botId: "finch", threadId: ROOM, sendId: "ask-card", fingerprint: "fixture" });
  sends.link(attempt.attemptId, answer.id);
  const key = sends.bind([attempt.attemptId], { generation: "gen-own", providerInstanceId: "engine" })[0]!;
  const sending: OwnerSendBinding = { attemptId: key.attemptId, bindingEpoch: key.bindingEpoch, generation: "gen-own" };
  return { rows: () => [ask, { ...answer, ...noteOf(answer.id) }], answer, sends, key, sending };
}
/** The same line in a round of the older queue (channel-queue.ts): the queue's binding, its invocation recorded before the round starts. */
function deliveringRound() {
  const room = deliveringRoom();
  room.sends.recordInvocation(room.key, room.sends.byId(room.key.attemptId)!.revision, false);
  return { ...room, sending: { ...room.sending, round: true as const } };
}
const noteOf = (id: string): Pick<Message, "withheldFromBots"> => {
  const row = database().prepare("SELECT json_extract(json,'$.withheldFromBots') AS w FROM messages WHERE thread_id=? AND id=?").get(ROOM, id) as { w: unknown };
  return row.w === 1 ? { withheldFromBots: true } : {};
};
/** A room that used memory (a receipt), so the paused read judges its lines instead of reading them as they are. */
function usedMemory() {
  database().prepare(`INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at)
    VALUES ('fixture-bundle',?,'fake',NULL,'[]','[]','[]',0,0,1,'delivered',?)`).run(ROOM, Date.now());
}
const active = (rows: Message[], sending?: OwnerSendBinding) => roomTranscriptForTurn(LineageAllowance.tool(1_000_000_000), ROOM, rows, true, access("finch"), undefined, undefined, undefined, sending);
const paused = (rows: Message[], sending?: OwnerSendBinding) => roomTranscriptWithoutMemory(LineageAllowance.tool(1_000_000_000), ROOM, rows, true, undefined, false, { reader: { audience: null }, sending })!;
const reads = (view: { messages: readonly Message[]; withheld: ReadonlySet<string> }, id: string) => view.messages.some(m => m.id === id) && !view.withheld.has(id);
const present = (view: { messages: readonly Message[] }, id: string) => view.messages.some(m => m.id === id);

for (const [mode, build] of [["memory active", active], ["memory paused", paused]] as const) {
  it(`R1 (${mode}): the turn bound to the send reads the owner's answer as written and checks it, so no note is set`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    const view = build(room.rows(), room.sending);
    expect(reads(view, room.answer.id)).toBe(true);
    expect(view.checked.has(room.answer.id)).toBe(true);
  });

  it(`G-ownflag (${mode}): a stored note on the line being delivered still withholds it`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    updateMessage(ROOM, { ...room.answer, withheldFromBots: true });
    const view = build(room.rows(), room.sending);
    // R1 removes only the send-state reason: the stored note (deny-read.ts own-flag) is the owner's record and still holds
    expect(reads(view, room.answer.id)).toBe(false);
    expect(view.withheld.has(room.answer.id)).toBe(true);
  });

  it(`M-BINDING guard (${mode}): a turn of another generation is not delivering the send, and reads neither it nor a stand-in`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    const view = build(room.rows(), { ...room.sending, generation: "gen-other" });
    expect(present(view, room.answer.id)).toBe(false);
    expect(view.checked.has(room.answer.id)).toBe(false);
  });

  it(`G4 (${mode}): once the delivering binding is sealed (an owner Stop during setup), a rebuild of that turn no longer reads the words`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    room.sends.seal(room.key, room.sends.byId(room.key.attemptId)!.revision, "stop-fixture");
    const view = build(room.rows(), room.sending);
    expect(present(view, room.answer.id)).toBe(false);
    expect(view.checked.has(room.answer.id)).toBe(false);
  });

  it(`G4-rebound (${mode}): a turn whose binding was sealed and handed to a newer turn no longer reads the words`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    // index.ts pinned owner send: the next turn seals the binding it takes over and binds the send to its own generation
    room.sends.transaction(() => {
      room.sends.seal(room.key, room.sends.byId(room.key.attemptId)!.revision);
      room.sends.bind([room.key.attemptId], { generation: "gen-next", providerInstanceId: "engine" });
    });
    expect(room.sends.byId(room.key.attemptId)?.phase).toBe("starting");
    const view = build(room.rows(), room.sending);
    expect(present(view, room.answer.id)).toBe(false);
    expect(view.checked.has(room.answer.id)).toBe(false);
  });

  it(`round (${mode}): the round an owner line started reads it by the queue's binding, and nothing else does`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRound(), read = (sending?: OwnerSendBinding) => present(build(room.rows(), sending), room.answer.id);
    expect(reads(build(room.rows(), room.sending), room.answer.id)).toBe(true);
    expect({ noBinding: read(), pinned: read({ ...room.sending, round: undefined }), otherGeneration: read({ ...room.sending, generation: "gen-other" }), otherEpoch: read({ ...room.sending, bindingEpoch: 9 }) })
      .toEqual({ noBinding: false, pinned: false, otherGeneration: false, otherEpoch: false });
    updateMessage(ROOM, { ...room.answer, withheldFromBots: true });
    expect(build(room.rows(), room.sending).withheld.has(room.answer.id)).toBe(true);
    updateMessage(ROOM, room.answer);
    room.sends.seal(room.key, room.sends.byId(room.key.attemptId)!.revision, "stop-fixture");
    expect(read(room.sending)).toBe(false);
  });

  it(`R3 (${mode}): a send that ended unsubmitted stays the withheld stand-in for the turn that had bound it`, () => {
    if (mode === "memory paused") usedMemory();
    const room = deliveringRoom();
    database().prepare("UPDATE send_attempts SET phase='terminal',terminal_outcome='stopped',revision=revision+1 WHERE attempt_id=?").run(room.key.attemptId);
    const view = build(room.rows(), room.sending);
    expect(present(view, room.answer.id)).toBe(true);
    expect(view.withheld.has(room.answer.id)).toBe(true);
  });
}

it("a non-owner audience is unchanged: the line being delivered stays out of its transcript", () => {
  usedMemory();
  const room = deliveringRoom();
  const view = roomTranscriptWithoutMemory(LineageAllowance.tool(1_000_000_000), ROOM, room.rows(), false, undefined, false, { reader: { audience: null }, sending: room.sending })!;
  expect(present(view, room.answer.id)).toBe(false);
});

it("a non-owner audience is unchanged: the line a round is delivering stays out of its transcript", () => {
  usedMemory();
  const room = deliveringRound();
  const view = roomTranscriptWithoutMemory(LineageAllowance.tool(1_000_000_000), ROOM, room.rows(), false, undefined, false, { reader: { audience: null }, sending: room.sending })!;
  expect(present(view, room.answer.id)).toBe(false);
});
