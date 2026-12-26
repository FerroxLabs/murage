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
import { closeDatabase, database, transaction } from "./database.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { appendMessage, updateMessage } from "./message-db.ts";
import { clearCardAnswerSendStamps } from "./owner-card-answer-stamps-1026.ts";
import { groupDeletionKey, initializeOwnerDeletions } from "./owner-deletions.ts";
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

it.each([
  "answered", "stale note", "interrupted write", "failed turn", "missing reply", "unrelated turn", "pruned turn",
  "stop token", "stop line", "forgotten", "forgotten note", "denied thread", "deleted thread", "deleted room",
] as const)("checks the saved proof for a waiting line: %s", which => {
  const db = database();
  const note = which === "stale note" || which === "interrupted write" ? true : which === "forgotten note" ? "forgotten" : undefined;
  const line: Message = { id: "line", at: 1, role: "user", kind: "text", text: WORDS, parentId: null, sendId: "typed", requestId: "root", withheldFromBots: note };
  appendMessage(ROOM, line);
  if (which !== "missing reply") appendMessage(ROOM, { id: "reply", at: 2, role: "bot", kind: "text", text: "Noted.", parentId: "line", requestId: "turn" });
  if (which === "stop line") appendMessage(ROOM, { id: "restart-stop-root", at: 3, role: "bot", kind: "activity", text: "", parentId: "line", requestId: "root" });
  const sends = new SendAttemptStore(db);
  const { attemptId } = sends.create({ ownerId: "closing", botId: "finch", threadId: ROOM, sendId: "typed", fingerprint: "fixture" });
  sends.link(attemptId, line.id);
  db.prepare("UPDATE send_attempts SET phase='starting',delivery='uncertain',stop_gen=? WHERE attempt_id=?").run(which === "stop token" ? "stop" : null, attemptId);
  db.prepare("UPDATE send_replay_exclusions SET reason='uncertain' WHERE attempt_id=?").run(attemptId);
  if (which !== "pruned turn") db.prepare(`INSERT INTO room_requests(id,root_id,parent_id,group_id,verb,from_kind,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,source_message_id,result_message_id)
    VALUES ('turn','root','root','closing','room_turn','owner','desktop',?,'fixture',0,0,'turn',?,1,?,'reply')`)
    .run(ROOM, which === "failed turn" ? "failed" : "done", which === "unrelated turn" ? "other" : line.id);
  if (which === "forgotten") recordForgetRefs(db, [{ threadId: ROOM, kind: "message", id: line.id }]);
  if (which === "denied thread") db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES ('thread',?,1,1)").run(ROOM);
  if (which === "deleted thread" || which === "deleted room") {
    initializeOwnerDeletions(db);
    db.prepare("INSERT INTO owner_deleted_threads VALUES (?,1)").run(which === "deleted thread" ? ROOM : groupDeletionKey("closing"));
  }
  const repair = (interrupt = false) => clearCardAnswerSendStamps({
    db, isRoomThread: () => true,
    clear: (thread, id, within) => transaction(() => {
      expect(id).toBe(line.id);
      updateMessage(thread, { ...line, withheldFromBots: undefined }, within);
    }),
    arrived: id => {
      sends.arrivedInRoom(id);
      if (interrupt) throw new Error("fixture write interrupted");
    },
  });
  if (which === "interrupted write") {
    expect(repair(true)).toBe(0);
    expect(noteOf(line.id)).toEqual({ withheldFromBots: true });
    expect(sends.byId(attemptId)!.replayPolicy).toBe("exclude");
  }
  const clearNote = which === "stale note" || which === "interrupted write";
  expect(repair()).toBe(clearNote ? 1 : 0);
  if (clearNote) expect(noteOf(line.id)).toEqual({});
  const read = which === "answered" || clearNote;
  expect(sends.byId(attemptId)!.replayPolicy).toBe(read ? "allow" : "exclude");
  expect(db.prepare("SELECT reason FROM send_replay_exclusions WHERE attempt_id=?").get(attemptId))
    .toEqual(read ? undefined : { reason: "uncertain" });
  const revision = sends.byId(attemptId)!.revision;
  expect(repair()).toBe(0);
  expect(sends.byId(attemptId)!.revision).toBe(revision);
});
