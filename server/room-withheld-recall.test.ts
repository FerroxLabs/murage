import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 0.1.61 lane T2, gaps 1 and 2: a room reply withheld from the transcript
// (what it used was forgotten, deleted or changed) is withheld everywhere
// else it lives too: its captured chunk in recall and memory search, the
// room checkpoint built from it, and every copy of it mirrored into a pair
// room or back into the room that asked.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ensureRecallViewSchema, setRecallCopyWaitForTest } from "./memory/recall-view-schema.ts";
import { join } from "node:path";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { afterEach as thawAfterEach, beforeEach as thawBeforeEach } from "vitest";
import { thawRootSetWritesForTest } from "./memory/replay-lineage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
// 1.0.2: this test models a 1.0.1 file (legacy root-set rows) for the read-time judge, which still decides legacy data until S6.
thawBeforeEach(() => thawRootSetWritesForTest(true));
thawAfterEach(() => thawRootSetWritesForTest(false));
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, memoryHoldCode, transaction } from "./database.ts";
import { MEMORY_OPEN_HOLD, MEMORY_OPEN_HOLD_MESSAGE, MEMORY_OPEN_HOLD_MESSAGE_DISK, MEMORY_OPEN_HOLD_MESSAGE_HELD, memoryOpenHoldMessage, RESCUE_MARKER } from "./memory/open-set-aside.ts";
import { DatabaseBusyError, DiskFloorRefusal } from "./db-busy.ts";
import { setIntegrityFlags } from "./memory/integrity-flags.ts";
import { memoryState } from "./memory/repository.ts";
import { memoryOwnerRoute } from "./memory/settings.ts";
import { setWakeInstallFaultForTest } from "./memory/wake.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import { captureSource, captureThreadDeletion } from "./memory/capture.ts";
import { storeAnchorMessage } from "./memory/testing/anchor-message.ts";
import { claimMemoryJob, publishMemoryWork } from "./memory/jobs.ts";
import { captureWork } from "./memory/chunks.ts";
import { refreshMemoryCheckpoint } from "./memory/consolidate.ts";
import { correctMemory, ownerMemoryTicket, saveMemoryCandidate } from "./memory/authority.ts";
import { forgetMemory } from "./memory/forget.ts";
import { drainRevokeMarker } from "./memory/memory-revocation.ts";
import { commitRevoke, openBulkRevoke, setSettleFaultForTest } from "./memory/revoke-commit.ts";
import { lineageBackfillSlice, lineageDowngradeMarked, lineageDowngradeSlice } from "./memory/lineage-backfill.ts";
import { downgradeMemorySchema } from "./memory/schema.ts";
import { buildMemoryBundle, hydrateMemoryRecord } from "./memory/bundle.ts";
import { MEMORY_HANDLE_LIMIT } from "../shared/memory.ts";
import { searchMemory, type MemorySearchBridge } from "./memory/search.ts";
import { filterMemoryReplay, roomReplayWithheld } from "./memory/disclosures.ts";
import { insertMessage } from "./message-db.ts";
import { writtenWithReceipts } from "./memory/testing/legacy-file-model.ts";
import { capturedMessageWithheld } from "./memory/replay-lineage.ts";
import { lineOf } from "./memory/revoke-marker.ts";
import { readFileSync } from "node:fs";
import type { Message } from "./store.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { denyGeneration, denyLookup, memoryLookup, preparedWindowIdentity, refsLookup } from "./memory/deny-read.ts";
import { memoryRefKey, OWNER_TURN_READER, type LineageReader, type PreparedWindow } from "./memory/lineage-types.ts";

const roster: MemoryRoster = {
  bots: [
    { id: "finch", threadId: "finch-direct", section: "Dev Shop" },
    { id: "dax", threadId: "dax-direct", section: "Operations" },
  ],
  groups: [
    { id: "closing", threadId: "closing-chat", memberIds: ["finch", "dax"] },
    { id: "pair", threadId: "pair-chat", memberIds: ["finch", "dax"] },
  ],
};
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

function access(botId: string, thread: string) {
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities(); registry.begin(botId, thread, "g");
  const token = registry.mint({ botId, threadId: thread, generation: "g", depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
}
const version = (id: string) => (database().prepare("SELECT max(version) AS version FROM memory_records WHERE id=?").get(id) as { version: number }).version;
function disclose(bundleId: string, thread: string, records: Array<{ id: string; version: number }>, outputs: string[]) {
  const a = access("dax", "dax-direct");
  database().prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,?,NULL,?,'[]',?,?,?,?,?,?)")
    .run(bundleId, thread, "fake", JSON.stringify(records), JSON.stringify(outputs), a.policyRevision, a.deletionEpoch, 10, "delivered", Date.now());
}
/** One of Dax's own memories, from his direct chat. */
function daxMemory() {
  reconcileMemoryRoster(roster);
  const text = "rows 83-86 went out on the 26th.";
  captureSource(database(), { id: "src-dax", threadId: "dax-direct", kind: "text", speaker: "owner", outcome: "recorded", text });
  const record = saveMemoryCandidate(text, [{ sourceId: "src-dax", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], "k-dax", access("dax", "dax-direct"));
  database().prepare("UPDATE memory_records SET state='active' WHERE id=?").run(record);
  return record;
}
/** A message captured the way the harness captures a room line, through a
 * real capture job, so its chunk is recallable and the checkpoint can roll. */
function captured(thread: string, messageId: string, speaker: string, text: string) {
  const id = `message:${thread}:${messageId}`;
  storeAnchorMessage(database(), thread, messageId, text, speaker === "owner" ? "user" : "bot");
  captureSource(database(), { id, threadId: thread, messageId, kind: "text", speaker, outcome: "recorded", text });
  // publish every pending capture (the owner's memory source included)
  let jobId = "";
  for (let work = claimMemoryJob("t2-worker"); work; work = claimMemoryJob("t2-worker")) {
    publishMemoryWork(work, "t2-worker", captureWork(work));
    if (work.sourceId === id) jobId = work.id;
  }
  if (!jobId) throw new Error(`fixture did not capture ${id}`);
  return jobId;
}
const REPLY = "Rows 83-86 went out on the 26th, the vendor confirmed it in writing.";
/** Dax answers in the room from his own memory; the answer is captured. */
function daxRoomReply() {
  const record = daxMemory();
  disclose("b-dax", "closing-chat", [{ id: record, version: version(record) }], ["m-dax"]);
  const job = captured("closing-chat", "m-dax", "dax", REPLY);
  return { record, job };
}
const chunkOf = (sourceId: string) => database().prepare("SELECT r.id,r.version FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version WHERE e.source_id=? AND r.kind='source' AND r.state='active'").get(sourceId) as { id: string; version: number };
// forget marks inside a wall-clock slice; on a loaded runner the marker is not done on return, and a source still "checking" reads the limit
// error before the withheld-reply check. Finish the marker so the tests judge the settled state, as on a fast machine.
const forget = (record: string) => { const out = forgetMemory(ownerMemoryTicket(), { kind: "record", id: record }); drainRevokeMarker(database()); return out; };

it("gap 1: the chunk captured from a withheld room reply is not recalled or found again", async () => {
  const { record } = daxRoomReply();
  const chunk = chunkOf("message:closing-chat:m-dax");
  expect(chunk).toBeTruthy();
  expect(hydrateMemoryRecord(chunk.id, chunk.version, access("finch", "closing-chat"), {allowance: LineageAllowance.tool(1_000_000_000)}).text).toContain("83-86");
  forget(record);
  expect([...roomReplayWithheld(LineageAllowance.tool(), "closing-chat", [{ id: "m-dax" }])]).toEqual(["m-dax"]);
  const reader = access("finch", "closing-chat");
  expect(() => hydrateMemoryRecord(chunk.id, chunk.version, reader, {allowance: LineageAllowance.tool(1_000_000_000)})).toThrow("MEMORY_EVIDENCE_UNAVAILABLE");
  const bridge: MemorySearchBridge = { search: async () => ({ hits: [{ id: chunk.id, version: chunk.version, score: 1, lexical: true }], vectorRows: 0, coverageComplete: true }) };
  const found = await searchMemory("rows 83-86 vendor", reader, bridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(found.hits.map(hit => hit.id)).not.toContain(chunk.id);
  const bundle = await buildMemoryBundle("rows 83-86 vendor", reader, bridge, {allowance: LineageAllowance.tool()});
  expect(bundle.text).not.toContain("83-86");
});

it("gap 1: a record the room saved from a withheld reply is not recalled", () => {
  const { record } = daxRoomReply();
  const saved = saveMemoryCandidate("The vendor confirmed rows 83-86 in writing.", [{ sourceId: "message:closing-chat:m-dax", revision: 1, startByte: 0, endByte: Buffer.byteLength(REPLY) }], "k-room", access("finch", "closing-chat"));
  database().prepare("UPDATE memory_records SET state='active' WHERE id=?").run(saved);
  expect(hydrateMemoryRecord(saved, version(saved), access("finch", "closing-chat"), {allowance: LineageAllowance.tool(1_000_000_000)}).text).toContain("83-86");
  forget(record);
  expect(() => hydrateMemoryRecord(saved, version(saved), access("finch", "closing-chat"), {allowance: LineageAllowance.tool(1_000_000_000)})).toThrow("MEMORY_EVIDENCE_UNAVAILABLE");
});

it("gap 1: the room checkpoint built from a withheld reply leaves recall, and the next one is rebuilt without it", async () => {
  const { record, job } = daxRoomReply();
  const first = refreshMemoryCheckpoint(job);
  expect(first.status).toBe("updated");
  const empty: MemorySearchBridge = { search: async () => ({ hits: [], vectorRows: 0 }) };
  expect((await buildMemoryBundle("", access("finch", "closing-chat"), empty, {allowance: LineageAllowance.tool()})).text).toContain("83-86");
  forget(record);
  const after = await buildMemoryBundle("", access("finch", "closing-chat"), empty, {allowance: LineageAllowance.tool()});
  expect(after.text).not.toContain("83-86");
  // the owner speaks again: the checkpoint rolls, without the withheld reply
  const next = refreshMemoryCheckpoint(captured("closing-chat", "m-owner-2", "owner", "Thanks, let us move on to the invoices."));
  expect(next.status).toBe("updated");
  const rolled = database().prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(next.checkpointId!, next.version!) as { text: string };
  expect(rolled.text).toContain("invoices");
  expect(rolled.text).not.toContain("83-86");
  const again = await buildMemoryBundle("", access("finch", "closing-chat"), empty, {allowance: LineageAllowance.tool()});
  expect(again.text).toContain("invoices");
});

it("gap 1: the owner's own words are never withheld for what a bot recalled", () => {
  const { record } = daxRoomReply();
  captured("closing-chat", "m-owner", "owner", "Please confirm rows 83-86.");
  forget(record);
  const owner = chunkOf("message:closing-chat:m-owner");
  expect(hydrateMemoryRecord(owner.id, owner.version, access("finch", "closing-chat"), {allowance: LineageAllowance.tool(1_000_000_000)}).text).toContain("confirm");
});

/** An owner pin quoting Dax's room reply. */
function pinOnReply() {
  const pinned = saveMemoryCandidate("Rows 83-86 went out on the 26th.", [{ sourceId: "message:closing-chat:m-dax", revision: 1, startByte: 0, endByte: Buffer.byteLength(REPLY) }], "k-pin", access("finch", "closing-chat"));
  database().prepare("UPDATE memory_records SET state='active',owner_pinned=1 WHERE id=?").run(pinned);
  return pinned;
}
const nothing: MemorySearchBridge = { search: async () => ({ hits: [], vectorRows: 0 }) };

// 0.1.61 third check, P1: a pinned room note quoting a reply bots no longer
// see kept going to every bot, its words included.
it("P1: an owner pin resting on a withheld reply is left out of the turn, and named for the owner", async () => {
  const { record } = daxRoomReply();
  const pinned = pinOnReply();
  const before = await buildMemoryBundle("", access("finch", "closing-chat"), nothing, {allowance: LineageAllowance.tool()});
  expect(before.text).toContain("83-86");
  expect(before.withheldPins).toBeUndefined();
  forget(record);
  const reader = access("finch", "closing-chat");
  const after = await buildMemoryBundle("rows 83-86", reader, nothing, {allowance: LineageAllowance.tool()});
  expect(after.text).not.toContain("83-86");
  expect(after.pinned).toEqual([]);
  expect(after.withheldPins).toEqual([{ id: pinned, version: version(pinned) }]);
  // no other door hands it over: hydration and memory search refuse it too
  expect(() => hydrateMemoryRecord(pinned, version(pinned), reader, {allowance: LineageAllowance.tool(1_000_000_000)})).toThrow("MEMORY_EVIDENCE_UNAVAILABLE");
  const bridge: MemorySearchBridge = { search: async () => ({ hits: [{ id: pinned, version: version(pinned), score: 1, lexical: true }], vectorRows: 0, coverageComplete: true }) };
  expect((await searchMemory("rows 83-86", reader, bridge, {allowance: LineageAllowance.tool(1_000_000_000)})).hits.map(hit => hit.id)).not.toContain(pinned);
});

it("P1: a pin that comes to rest on a withheld reply while recall waits is left out, not a refused turn", async () => {
  daxRoomReply();
  const pinned = pinOnReply();
  // An owner forget moves the deletion epoch and refuses the whole turn
  // (assertMemoryAccess); a change that moves no epoch reaches the re-check.
  const bridge: MemorySearchBridge = { search: async () => { database().prepare("UPDATE memory_sources SET state='deleted' WHERE id='src-dax'").run(); return { hits: [], vectorRows: 0, coverageComplete: true }; } };
  const bundle = await buildMemoryBundle("rows 83-86", access("finch", "closing-chat"), bridge, {allowance: LineageAllowance.tool()});
  expect(bundle.text).not.toContain("83-86");
  expect(bundle.pinned).toEqual([]);
  expect(bundle.withheldPins).toEqual([{ id: pinned, version: version(pinned) }]);
});

it("P1: a reply made with a clean pin stays visible; one made with a pin that later rests on a forgotten reply is withheld", () => {
  const { record } = daxRoomReply();
  const pinned = pinOnReply();
  // Finch answers twice in the room: once with nothing remembered, once
  // with the pin in his remembered context.
  disclose("b-plain", "closing-chat", [], ["m-finch-plain"]);
  captured("closing-chat", "m-finch-plain", "finch", "Plain answer.");
  disclose("b-pinned", "closing-chat", [{ id: pinned, version: version(pinned) }], ["m-finch-pinned"]);
  captured("closing-chat", "m-finch-pinned", "finch", "Answer made with the pin.");
  expect([...roomReplayWithheld(LineageAllowance.tool(), "closing-chat", [{ id: "m-finch-plain" }, { id: "m-finch-pinned" }])]).toEqual([]);
  forget(record);
  // the reply given the pin's words carries what was forgotten; the other does not
  expect([...roomReplayWithheld(LineageAllowance.tool(), "closing-chat", [{ id: "m-finch-plain" }, { id: "m-finch-pinned" }])]).toEqual(["m-finch-pinned"]);
});

/** Dax's delegated answer in his own task thread, and its copy posted by the
 * harness into the pair room. */
function mirroredReply() {
  const record = daxMemory();
  disclose("b-task", "dax-direct", [{ id: record, version: version(record) }], ["m-original"]);
  // the original is stored where it was written: a copy is shown only while the message it was copied from still is
  // 1.0.2: written by the production writer inside the turn that was given the receipt, so the line rests on it (mem_lsn, footprint)
  writtenWithReceipts("dax-direct", "dax", ["b-task"], () => insertMessage("dax-direct", { id: "m-original", role: "bot", kind: "text", text: REPLY, at: Date.now(), from: { botId: "dax", name: "Dax", color: "#000" } }), () => "m-original");
  captured("dax-direct", "m-original", "dax", REPLY);
  const copy: Message = { id: "m-copy", role: "bot", kind: "text", text: REPLY, at: Date.now(), from: { botId: "dax", name: "Dax", color: "#000" }, copyOf: { threadId: "dax-direct", messageIds: ["m-original"] } };
  insertMessage("pair-chat", copy);
  captured("pair-chat", "m-copy", "dax", REPLY);
  return { record, copy };
}

// MAIN-RULING :34049 (1), provisional for M18c: content holds cover citing replies and their copies, while an unrelated reply stays shown.
it("gap 2 S1: a citing reply and its copy are withheld from replay; an unrelated reply stays shown", () => {
  reconcileMemoryRoster(roster);
  const unrelated = { id: "m-unrelated", role: "bot", kind: "text", text: "The meeting starts at noon.", at: Date.now() } as const;
  disclose("b-unrelated", "dax-direct", [], [unrelated.id]);
  writtenWithReceipts("dax-direct", "dax", ["b-unrelated"], () => insertMessage("dax-direct", unrelated));
  captured("dax-direct", unrelated.id, "dax", unrelated.text);
  const { record, copy } = mirroredReply();
  insertMessage("pair-chat", { id: "m-ask", role: "user", kind: "text", text: "when did the rows go out?", at: Date.now() }); // 1.0.2: once any line row exists, a replayed line with no row reads "checking"; real replays hold only stored lines
  const pair = [{ id: "m-ask", role: "user" }, copy];
  expect([...roomReplayWithheld(LineageAllowance.tool(), "pair-chat", pair)]).toEqual([]);
  const checking = new Set<string>();
  const finch = () => filterMemoryReplay(LineageAllowance.tool(), "pair-chat", pair, access("finch", "pair-chat"), { persist: false, checking }).map(m => m.id);
  const direct = () => [...roomReplayWithheld(LineageAllowance.tool(), "dax-direct", [unrelated, { id: "m-original" }])];
  expect(direct()).toEqual([]);
  expect(finch()).toEqual(["m-ask", "m-copy"]);
  forget(record);
  expect(direct()).toEqual(["m-original"]);
  expect([...roomReplayWithheld(LineageAllowance.tool(), "pair-chat", pair)]).toEqual(["m-copy"]);
  // Another bot sees the owner message and the held copy is already settled.
  expect({ shown: finch(), checking: [...checking] }).toEqual({ shown: ["m-ask"], checking: [] });
});

it("gap 2: forgetting the original message itself withholds its copy", () => {
  const { copy } = mirroredReply();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  expect([...roomReplayWithheld(LineageAllowance.tool(), "pair-chat", [copy])]).toEqual(["m-copy"]);
});

it("gap 2 S1: the copy's own captured chunk leaves another bot's recall when the record its original read is forgotten", () => {
  const { record } = mirroredReply();
  const chunk = chunkOf("message:pair-chat:m-copy");
  const read = () => hydrateMemoryRecord(chunk.id, chunk.version, access("finch", "pair-chat"), { allowance: LineageAllowance.tool(1_000_000_000) });
  expect(read().text).toContain("83-86");
  forget(record);
  expect(read).toThrow(/MEMORY_RECORD_UNAVAILABLE/);
});

it("gap 2 P1: the copy's own captured chunk leaves recall with the forgotten original line", () => {
  mirroredReply();
  const chunk = chunkOf("message:pair-chat:m-copy");
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  expect(() => hydrateMemoryRecord(chunk.id, chunk.version, access("finch", "pair-chat"), {allowance: LineageAllowance.tool(1_000_000_000)})).toThrow(/MEMORY_(EVIDENCE|RECORD)_UNAVAILABLE/); // (1.0.2: the chunk is marked denied (deny-memory), which refuses it as an unavailable record)
});

it("gap 2 S1: a copy owed to the asking bot's next turn is withheld when the record its original read is forgotten", () => {
  const { record } = mirroredReply();
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
  forget(record);
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
});

it("gap 2 P1: a copy owed to the asking bot's next turn is known withheld once its original line is forgotten (external delivery hands over the withheld line)", () => {
  mirroredReply();
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
  // the delivery path reads it this way (server/index.ts, planExternalDelivery input)
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  expect(source).toContain("const verdict = memoryNotOwner ? (personTurnReader ? personCopyHandOver(personCopyReaders, bot.id, threadId, message, personTurnScopes()) : { withheld: true, unproven: false }) : repliesKeptFromChat(database(), threadId, [message]).size ? { withheld: true, unproven: false } : capturedMessageVerdict(allowance, threadId, id);");
  expect(source).toContain("if (verdict.withheld) { pendingWithheld.add(id); return { id, text: withheldRoomLine(message, false, verdict.unproven), source }; }");
});

/** A later line of Dax's task thread (after m-original, so under the range a forget of m-original writes) and its copy in the pair room. */
function mirroredLater() {
  disclose("b-later", "dax-direct", [], ["m-later"]);
  writtenWithReceipts("dax-direct", "dax", ["b-later"], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: Date.now(), from: { botId: "dax", name: "Dax", color: "#000" } }), () => "m-later");
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: Date.now(), from: { botId: "dax", name: "Dax", color: "#000" }, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
}
/** P1 class sweep (q1026-l5revokewalk-r19 SITES.md): every commit site that hides a line of a chat hides that line's mirrored copies too
 * (revoke-commit.ts writeCopies), one row per site, each through its production entry. The walk did this before the SIMPLE port. */
const COPY_SITES: ReadonlyArray<readonly [string, () => void, string]> = [
  ["a source forget, its own line", () => forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" }), "m-copy"],
  ["a source forget, a later line under its range", () => forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" }), "m-copy-later"],
  ["a chat delete, every line of the chat", () => captureThreadDeletion(database(), "dax-direct"), "m-copy-later"],
  // the chunk captured from m-original is a record whose evidence is that line's source (seedForgetSupport marks the line)
  ["a record forget, its supporting source's line", () => { forget(chunkOf("message:dax-direct:m-original").id); }, "m-copy"],
  // the two roots only the upgrade seed commits (lineage-backfill.ts:845 a forgotten line, :895 a receipt the old judge withheld), through the
  // same commitRevoke it calls
  ["an upgrade-seeded line forget, a later line under its range", () => { commitRevoke(database(), { kind: "line", threadId: "dax-direct", messageIds: ["m-original"], cause: "forget" }); }, "m-copy-later"],
  ["an upgrade-seeded receipt-content root, its output's line", () => { commitRevoke(database(), { kind: "receipt", bundleId: "b-later", cause: "receipt-content" }); }, "m-copy-later"],
  // MAIN-RULING :21877 (3) (FABLE :21625 Medium): the unplaced site (revoke-commit.ts commitRevoke line case, a named line with no lineage row
  // yet: the whole chat up to now, from FIRST_LSN), through the same commitRevoke the upgrade seed calls
  ["an upgrade-seeded line forget of a line with no lineage row yet, every line of the chat", () => { commitRevoke(database(), { kind: "line", threadId: "dax-direct", messageIds: ["m-unplaced"], cause: "forget" }); }, "m-copy-later"],
];
for (const [site, act, copyId] of COPY_SITES) {
  it(`gap 2 P1 copies: ${site} withholds its mirrored copy at delivery`, () => {
    mirroredReply(); mirroredLater();
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", copyId)).toBe(false);
    act();
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", copyId)).toBe(true);
  });
}

// ASTRA r65 pass 2 High: a bounded forget (the U2 seed's owner forget ends at the newest affected turn + 1, lineage-backfill.ts:810,844-845)
// hides a later reply of that turn by its turn lsn (deny-read.ts:418-420) while the reply's own lsn is past the bound; its copy goes too
it("gap 2 P1 copies: an upgrade-seeded bounded line forget hides a later reply of the bound's turn and withholds that reply's copy", () => {
  mirroredReply();
  // one turn of Dax's task thread writing two lines (a preamble, then the reply), and the reply's copy in the pair room
  const dax = { botId: "dax", name: "Dax", color: "#000" };
  writtenWithReceipts("dax-direct", "dax", [], () => { insertMessage("dax-direct", { id: "m-pre", role: "bot", kind: "text", text: "Checking rows 87-90.", at: Date.now(), from: dax }); insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: Date.now(), from: dax }); });
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: Date.now(), from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  const later = lineOf(database(), "dax-direct", "m-later")!;
  const until = Number(later.turn_lsn) + 1;
  expect(Number(later.lsn)).toBeGreaterThan(until);
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
  commitRevoke(database(), { kind: "line", threadId: "dax-direct", messageIds: ["m-original"], cause: "forget" }, { inline: false, until });
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(true);
});

/** FABLE :21625: one copy of TWO adjacent lines of Dax's task thread, written by the live writer (insertMessage), which carries the two
 * originals as ONE range carry (lineage-write.ts resolveRefs merges adjacent lines), not as points. */
function mirroredBoth() {
  mirroredReply(); mirroredLater();
  insertMessage("pair-chat", { id: "m-copy-both", role: "bot", kind: "text", text: `${REPLY} Rows 87-90 follow on the 30th.`, at: Date.now(), from: { botId: "dax", name: "Dax", color: "#000" }, copyOf: { threadId: "dax-direct", messageIds: ["m-original", "m-later"] } });
  captured("pair-chat", "m-copy-both", "dax", `${REPLY} Rows 87-90 follow on the 30th.`);
  // precondition: the stored carry of the copy is one range over both originals (from < to), the shape the fix must read
  const carries = database().prepare("SELECT c.from_lsn AS f,c.to_lsn AS t FROM memory_lineage_carry c JOIN memory_thread_no p ON p.no=c.parent_thread_no JOIN memory_thread_no n ON n.no=c.child_thread_no JOIN memory_line_lineage cl ON cl.thread_no=c.child_thread_no AND cl.lsn=CAST(c.child_ref AS INTEGER) WHERE p.thread_id='dax-direct' AND n.thread_id='pair-chat' AND cl.message_id='m-copy-both' AND c.child_kind=0").all() as { f: number; t: number }[];
  expect(carries.length).toBe(1);
  expect(Number(carries[0]!.f)).toBeLessThan(Number(carries[0]!.t));
}
const RANGE_COPY_SITES: ReadonlyArray<readonly [string, () => void]> = [
  ...COPY_SITES.map(([site, act]) => [site, act] as const),
  ["a source forget of the copy's SECOND original only", () => forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-later" })],
];
for (const [site, act] of RANGE_COPY_SITES) {
  it(`gap 2 P1 range copy: ${site} withholds a copy of two adjacent lines at delivery`, () => {
    mirroredBoth();
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-both")).toBe(false);
    act();
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-both")).toBe(true);
  });
}
// MAIN-RULING :21877 (3) (FABLE :21625 Medium): the settle site (revoke-commit.ts settleIn). A 1.0.25 file opened with an unfinished job and
// a receipt its owner revoked is settled by the real open (database.ts settleOlderBuildRevokes): the receipt's rows and its copies' point
// rows, audience-only (memory_revoke_audience), so a bot or person reading the copy is refused and the owner still reads it.
// the audience reader holds every scope of the store, so only a revoke row withholds the copy (an empty set withholds it by its footprint)
const OWNER_READER: LineageReader = { audience: null };
const audienceReader = (): LineageReader => ({ audience: { owner: false, scopeIds: database().prepare("SELECT id FROM memory_scopes").all().map(row => String(row.id)) } });
const readCopy = (id: string, reader: LineageReader) => denyLookup(database(), { threadId: "pair-chat", lines: [{ messageId: id, author: "generated" }] }, reader).get(id)!.state;
for (const copyId of ["m-copy-later", "m-copy-both"]) it(`gap 2 P1 copies: the open of a 1.0.25 file settles a revoked receipt and withholds its output's copy ${copyId} from audience readers`, () => {
  mirroredBoth();
  expect(readCopy(copyId, audienceReader())).toBe("shown");
  // the revoke as 1.0.25 left it: the receipt flipped, its job unfinished (the flip queue is the open's to settle, no runner runs here)
  database().prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='b-later'").run();
  database().prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(9000,'line','{\"kind\":\"line\"}',1,1,'flow','','active')").run();
  closeDatabase(); database();
  expect(database().prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=9000").get()).toEqual({ state: "done" });
  expect(readCopy(copyId, audienceReader()), "audience reader").toBe("withheld");
  expect(readCopy(copyId, OWNER_READER), "owner").toBe("shown");
});
// ASTRA r63 precheck High (MAIN-RULING :21877 (1), the settle site): a 1.0.25 source forget marked the original line and its range, then
// left the copies to its walk; stopped before the walk reached a copy, the file holds the job unfinished and no row for the copy. This build
// never walks it: the open settles it 'done', so the open itself must write the copy's row, or the forgotten words are delivered.
for (const [site, copyId, build] of [["a copy of the forgotten line", "m-copy", mirroredReply], ["a copy of a later line under its range", "m-copy-later", () => { mirroredReply(); mirroredLater(); }], ["a copy of two adjacent lines", "m-copy-both", mirroredBoth]] as const) it(`gap 2 P1 copies: the open of a 1.0.25 file with a source forget stopped before its walk reached ${site} withholds the copy`, () => {
  build();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  // the file as 1.0.25 left it: the newest job unfinished, the original's rows written, no row for any copy in the other chat
  const R = Number((database().prepare("SELECT max(revoke_id) AS r FROM memory_revoke_jobs").get() as { r: number }).r);
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  database().prepare("UPDATE memory_revoke_jobs SET state='active',phase='flow' WHERE revoke_id=?").run(R);
  expect(database().prepare("SELECT count(*) AS n FROM memory_deny_range WHERE revoke_id=? AND thread_id='dax-direct'").get(R)).toEqual({ n: 1 });
  closeDatabase(); database();
  expect(database().prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R)).toEqual({ state: "done" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", copyId)).toBe(true);
});
// ASTRA r63 BLOCK (astra2.out:3683, MAIN-RULING :27657): the same 1.0.25 walk owed through a U2 seed. A 1.0.25 upgrade stopped mid-U2: its
// 'seeding' bulk holds the tombstoned source's line root (lineage-backfill.ts seedTombstones), the original's rows written, its copies left
// to the frontier. The open drops that frontier (this build never walks a non-fold seeding bulk) and the backfill's activation ends the bulk
// 'done' with its window gone (lineage-backfill.ts:198, revoke-commit.ts activateBulkRevoke), so the open must write the copies' rows first.
// Control: a copy of a line before the forgotten one stays shown. Fold control: a fold bulk keeps its frontier through the open.
const U2_SEED_SITES = [["a copy of the forgotten line", "m-copy", mirroredReply], ["a copy of a later line under its range", "m-copy-later", () => { mirroredReply(); mirroredLater(); }], ["a copy of two adjacent lines", "m-copy-both", mirroredBoth]] as const;
function olderBuildU2Seed(cause: "upgrade-seed" | "fold", messageId: string, seed: [number, string] = [6, ""]): number {
  // the forgotten line's root, committed into the seed's bulk as U2 commits it
  const R = transaction(tx => { const R = openBulkRevoke(tx, cause, false); commitRevoke(tx, { kind: "line", threadId: "dax-direct", messageIds: [messageId], cause: "forget" }, { into: R }); return R; });
  // as 1.0.25 left it: no row for any copy in the other chat, the walk's line node still queued
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  const lsn = Number((database().prepare("SELECT l.lsn AS l FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id='dax-direct' AND l.message_id=?").get(messageId) as { l: number }).l);
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "line", threadId: "dax-direct", lsn }));
  // the certificate stopped in U2 with every seed step committed: the next slice activates the bulk (lineage-backfill.ts:198)
  const top = Number((database().prepare("SELECT max(rowid) AS r FROM messages").get() as { r: number }).r);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor=? WHERE id=1").run(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed, bulk: [R, 0] }));
  return R;
}
const seedState = (R: number) => database().prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(R);
const frontierRows = (R: number) => database().prepare("SELECT count(*) AS n FROM memory_revoke_frontier WHERE revoke_id=?").get(R);
for (const [site, copyId, build] of U2_SEED_SITES) it(`gap 2 P1 copies: a 1.0.25 U2 seed of a source forget, stopped before its walk reached ${site}, withholds the copy across the open and the activation`, () => {
  build();
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", copyId)).toBe(false);
  const R = olderBuildU2Seed("upgrade-seed", "m-original");
  closeDatabase(); database();
  expect(frontierRows(R)).toEqual({ n: 0 });
  while (lineageBackfillSlice(database()).more) { /* the persisted U2 resumes and activates its bulk */ }
  expect(seedState(R)).toEqual({ state: "done" });
  expect(database().prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=?").get(R)).toEqual({ n: 0 });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", copyId)).toBe(true);
});
// DESIGN-S2REST-1026 FWD leaves content ranges separate, so seed the -1 range a 1.0.25 file would have left on disk.
for (const [path, stop] of [["an unfinished job", () => {
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  const R = Number((database().prepare("SELECT max(revoke_id) AS r FROM memory_revoke_jobs").get() as { r: number }).r);
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  database().prepare("UPDATE memory_revoke_jobs SET state='active',phase='flow' WHERE revoke_id=?").run(R);
  return R;
}], ["an unfinished job holding only a range (a turn range: no point row, ASTRA r64 pass 2)", () => {
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-original" });
  const R = Number((database().prepare("SELECT max(revoke_id) AS r FROM memory_revoke_jobs").get() as { r: number }).r);
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=?").run(R);
  database().prepare("UPDATE memory_revoke_jobs SET state='active',phase='flow' WHERE revoke_id=?").run(R);
  return R;
}]] as const) it(`gap 2 P1 copies: a 1.0.25 file whose forget's range was coalesced, stopped as ${path} before its walk, withholds a copy of a later line`, () => {
  mirroredReply(); mirroredLater();
  const R = stop();
  expect(Number(database().prepare("UPDATE memory_deny_range SET revoke_id=-1,reason='coalesced' WHERE revoke_id=? AND thread_id='dax-direct'").run(R).changes)).toBe(1);
  expect(database().prepare("SELECT count(*) AS n FROM memory_deny_range WHERE revoke_id=? AND thread_id='dax-direct'").get(R)).toEqual({ n: 0 });
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* activation */ }
  expect(seedState(R)).toEqual({ state: "done" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(true);
});
// ASTRA r65 High: the audience-class coalesced row (-2, revoke-marker.ts coalesceRanges) is read through deny-read.ts:399 as a content mark
// when it is a point, so its copies' rows go under an audience-only id: the owner keeps the copy, an audience reader does not get it
it("gap 2 P1 copies: a 1.0.25 file holding an audience-only coalesced range keeps a copy of a line under it shown to the owner and withheld from an audience reader", () => {
  mirroredReply(); mirroredLater();
  database().prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES('dax-direct',0,?,-2,'coalesced-audience')").run(Number.MAX_SAFE_INTEGER);
  const R = Number((database().prepare("SELECT coalesce(max(revoke_id),0)+1 AS r FROM memory_revoke_jobs").get() as { r: number }).r);
  database().prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'bulk',?,0,0,'flow','','active')").run(R, JSON.stringify({ kind: "bulk", cause: "upgrade" }));
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* activation */ }
  expect(seedState(R)).toEqual({ state: "done" });
  expect(readCopy("m-copy-later", audienceReader())).toBe("withheld");
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
});
it("gap 2 P1 copies guard: a 1.0.25 U2 seed of a later line's forget leaves a copy of an earlier line shown across the open and the activation", () => {
  mirroredBoth();
  const R = olderBuildU2Seed("upgrade-seed", "m-later");
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* activation */ }
  expect(seedState(R)).toEqual({ state: "done" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(true);
});
it("gap 2 P1 copies guard: a fold bulk seeding the same forget keeps its frontier through the open and is walked after its activation", () => {
  mirroredReply();
  const R = olderBuildU2Seed("fold", "m-original");
  closeDatabase(); database();
  expect(frontierRows(R)).toEqual({ n: 1 });
  while (lineageBackfillSlice(database()).more) { /* activation */ }
  expect(seedState(R)).toEqual({ state: "active" });
});
// ASTRA rv-8db03bb788-astra-r2 LATE High: the U2 seed of an owner forget made before the upgrade bounds the line's range at the newest turn
// begun before the forget (lineage-backfill.ts:844), and every other root of the same bulk at that line keeps the bound (revoke-marker.ts:494);
// the copies those roots write follow the same bound, so a reply of a turn begun after the forget stays shown with its mirrored copy. One row
// per root that writes copies beside the bounded range in the bulk (revoke-commit.ts: the source root, a forgotten record's supporting source).
const U2_BOUND_SITES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["the forgotten source's own root", []],
  ["a forgotten record's supporting source", ["record"]],
  // ASTRA r67 precheck High: tombstone ids are random, so the record's may sort before its source's (lineage-backfill.ts seedTombstones)
  ["a forgotten record's supporting source whose tombstone sorts first", ["record", "first"]],
] as const;
for (const [site, extra] of U2_BOUND_SITES) it(`gap 2 P1 copies: an upgrade-seeded owner forget, through ${site}, keeps a clean later reply's copy shown with the reply`, () => {
  mirroredReply();
  const dax = { botId: "dax", name: "Dax", color: "#000" };
  const forgetAt = Date.now() + 1_000;
  // after the forget the owner asks again, and Dax's answer (a turn begun after the forget, built without the line) is copied to the pair room
  insertMessage("dax-direct", { id: "m-ask", role: "user", kind: "text", text: "And rows 87-90?", at: forgetAt + 1_000 });
  writtenWithReceipts("dax-direct", "dax", [], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 2_000, parentId: "m-ask", from: dax }));
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 3_000, from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  // the forget as an older build stored it, then the upgrade from the start of its seed (U2 step 0, the tombstones in id order)
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  if (extra.includes("record")) tomb.run(extra.includes("first") ? "t0-record" : "t2-record", "record", chunkOf("message:dax-direct:m-original").id, forgetAt);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor='',done=0 WHERE id=1").run();
  // MAIN-RULING :27915: through U2 with a restart: one slice stops after its first seeded root, the app restarts, U2 resumes and activates
  expect(lineageBackfillSlice(database(), { budgetMs: 0 }).more).toBe(true);
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* U2 resumes, seeds the rest and activates its bulk */ }
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  // the affected turn: the forgotten line and its copy are both withheld (the seed ran); the later clean reply and its copy are both shown
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("shown");
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
});
// ASTRA rv-813aab7d91-astra-r2 High 1: the bound reads only lines after the forgotten one, so when they all belong to an older turn that
// finished after it (overlapping turns), 1 + that turn's lsn is at or below the forgotten line and below its own turn: every copy-writing
// root of the bulk then left the forgotten line's own copy readable (lineage-backfill.ts forgetBound; revoke-commit.ts writeCopies)
for (const [site, extra] of U2_BOUND_SITES) it(`gap 2 P1 copies: an upgrade-seeded owner forget, through ${site}, withholds the forgotten line's copy when an older overlapping turn finished after it`, () => {
  const forgetAt = Date.now() + 1_000;
  // Ivy's turn opens first and writes a line, Dax's turn writes the original (and its copy goes to the pair room), Ivy's turn then ends after it
  writtenWithReceipts("dax-direct", "ivy", [], () => {
    insertMessage("dax-direct", { id: "m-ivy-pre", role: "bot", kind: "text", text: "Looking at the rows.", at: Date.now(), from: { botId: "ivy", name: "Ivy", color: "#111" } });
    mirroredReply();
    insertMessage("dax-direct", { id: "m-ivy-tail", role: "bot", kind: "text", text: "Done looking.", at: Date.now(), from: { botId: "ivy", name: "Ivy", color: "#111" } });
  });
  // precondition: the only line after the original belongs to a turn that began before the original's own turn
  const original = lineOf(database(), "dax-direct", "m-original")!, tail = lineOf(database(), "dax-direct", "m-ivy-tail")!;
  expect(Number(tail.lsn)).toBeGreaterThan(Number(original.lsn));
  expect(Number(tail.turn_lsn)).toBeLessThan(Number(original.turn_lsn));
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  if (extra.includes("record")) tomb.run(extra.includes("first") ? "t0-record" : "t2-record", "record", chunkOf("message:dax-direct:m-original").id, forgetAt);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor='',done=0 WHERE id=1").run();
  expect(lineageBackfillSlice(database(), { budgetMs: 0 }).more).toBe(true);
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* U2 resumes, seeds the rest and activates its bulk */ }
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
});
// arb-m18-r2 split 1 proof (MAIN-RULING :28043): the floor and a clean later turn together. An older overlapping turn ends after the forgotten line
// (without the floor at lineage-backfill.ts forgetBound the bound falls below the line) and a turn begun after the forget answers again (the
// copies follow the kept bound, revoke-commit.ts source root): the four results hold after activation and again after one more reopen
const expectOverlapAndLater = () => {
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("shown");
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
};
for (const [site, extra] of U2_BOUND_SITES) it(`gap 2 P1 copies: an upgrade-seeded owner forget, through ${site}, with an older overlapping turn ending after the forgotten line and a clean later turn, withholds the line and its copy and shows the later reply and its copy, also after a reopen`, () => {
  const forgetAt = Date.now() + 1_000;
  const ivy = { botId: "ivy", name: "Ivy", color: "#111" }, dax = { botId: "dax", name: "Dax", color: "#000" };
  writtenWithReceipts("dax-direct", "ivy", [], () => {
    insertMessage("dax-direct", { id: "m-ivy-pre", role: "bot", kind: "text", text: "Looking at the rows.", at: Date.now(), from: ivy });
    mirroredReply();
    insertMessage("dax-direct", { id: "m-ivy-tail", role: "bot", kind: "text", text: "Done looking.", at: Date.now(), from: ivy });
  });
  insertMessage("dax-direct", { id: "m-ask", role: "user", kind: "text", text: "And rows 87-90?", at: forgetAt + 1_000 });
  writtenWithReceipts("dax-direct", "dax", [], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 2_000, parentId: "m-ask", from: dax }));
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 3_000, from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  // precondition: the older turn's tail is the only line between the original and the later turn, and the later turn began after the original
  const original = lineOf(database(), "dax-direct", "m-original")!, tail = lineOf(database(), "dax-direct", "m-ivy-tail")!, later = lineOf(database(), "dax-direct", "m-later")!;
  expect(Number(tail.lsn)).toBeGreaterThan(Number(original.lsn));
  expect(Number(tail.turn_lsn)).toBeLessThan(Number(original.turn_lsn));
  expect(Number(later.turn_lsn)).toBeGreaterThan(Number(tail.lsn));
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  if (extra.includes("record")) tomb.run(extra.includes("first") ? "t0-record" : "t2-record", "record", chunkOf("message:dax-direct:m-original").id, forgetAt);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor='',done=0 WHERE id=1").run();
  expect(lineageBackfillSlice(database(), { budgetMs: 0 }).more).toBe(true);
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* U2 resumes, seeds the rest and activates its bulk */ }
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expectOverlapAndLater();
  closeDatabase(); database();
  expectOverlapAndLater();
});
// ASTRA r67 pass 3 High (astra3.out:2171): a 1.0.25 seed (one pass in tombstone id order) committed the record forget first and stopped before
// its source's: the bulk holds the supporting source's range to the commit (no bound yet), the record node queued, no copy row. The open must not
// hide the clean later reply's copy from that range before U2 resumes and bounds it.
// r69 (r68 Opus NOTE 1): the same seed under a downgrade that was interrupted (phase 'down', the u2 place in prev, lineage-backfill.ts:1028)
// is the same seed: the backfill resumes it from prev (lineage-backfill.ts:179-186), so the open resolves prev the same way
const STEP0_SEED_PHASES: Array<[string, (u2: string) => [string, string]]> = [
  ["u2", u2 => ["u2", u2]],
  ["an interrupted downgrade over it", u2 => ["down", JSON.stringify({ step: 0, thread: "", lsn: 0, key: "", hw: 0, gen: 0, prev: JSON.stringify(["u2", u2]) })]],
];
/** The file as 1.0.25 left a U2 seed stopped in step 0 after a forgotten record and before its source's forget: the record root in the seeding
 * bulk, its walk queued, no row for any copy in the other chat, the cursor at the record. Returns the bulk's id. */
function seedStoppedInStepZero(place: (u2: string) => [string, string]): number {
  mirroredReply();
  const dax = { botId: "dax", name: "Dax", color: "#000" };
  const forgetAt = Date.now() + 1_000;
  insertMessage("dax-direct", { id: "m-ask", role: "user", kind: "text", text: "And rows 87-90?", at: forgetAt + 1_000 });
  writtenWithReceipts("dax-direct", "dax", [], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 2_000, parentId: "m-ask", from: dax }));
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 3_000, from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  const record = chunkOf("message:dax-direct:m-original");
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t0-record", "record", record.id, forgetAt);
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  // as 1.0.25 left it: the record root in the seeding bulk, its walk queued, no row for any copy in the other chat, the cursor at the record
  const R = transaction(tx => { const R = openBulkRevoke(tx, "upgrade-seed", false); commitRevoke(tx, { kind: "memory", ref: { kind: "record", id: record.id }, cause: "forget" }, { into: R }); return R; });
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "record", id: record.id, version: record.version }));
  const top = Number((database().prepare("SELECT max(rowid) AS r FROM messages").get() as { r: number }).r);
  database().prepare("UPDATE memory_lineage_cert SET phase=?,ready=0,cursor=?,done=0 WHERE id=1").run(...place(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed: [0, "t0-record"], bulk: [R, 0] })));
  return R;
}
// The owner's own turn reads the durable rows only, no pending window (deny-read.ts:390-391, :718-720). The forgotten line's copy m-copy has
// its own captured source and record; between the open that sets the seed back to step 0 and the reseed's root, they must not read shown to it.
const ownTurnReads = (id: string) => { const source = `message:pair-chat:${id}`, record = chunkOf(source); return [
  memoryLookup(database(), [{ kind: "source", id: source }], OWNER_TURN_READER).get(memoryRefKey({ kind: "source", id: source }))!.state,
  memoryLookup(database(), [{ kind: "record", id: record.id, version: record.version }], OWNER_TURN_READER).get(memoryRefKey({ kind: "record", id: record.id, version: record.version }))!.state] };
it.each(STEP0_SEED_PHASES)("gap 2 P1 copies: after the open sets a 1.0.25 step-0 seed back (%s), the forgotten line's copy keeps its source and record from the owner's own turn until the reseed, also after a second open", (_name, place) => {
  seedStoppedInStepZero(place);
  closeDatabase(); database();
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  closeDatabase(); database();
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  drainUntilBlocked(); // the reseed commits the record root again and activates the bulk (bounded: a blocked slice reaches the phase check, C5)
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  expect(ownTurnReads("m-copy-later")).toEqual(["shown", "shown"]);
});
it.each(STEP0_SEED_PHASES)("gap 2 P1 copies: a 1.0.25 U2 seed stopped after a forgotten record and before its source's forget (%s) keeps a clean later reply's copy shown with the reply", (_name, place) => {
  seedStoppedInStepZero(place);
  closeDatabase(); database();
  drainUntilBlocked(); // U2 resumes at the source forget, seeds the rest and activates its bulk (bounded, C5)
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("shown");
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
});
// MAIN-RULING :28043 (arb-m18-r2 split 2, rv-813aab7d91-astra-r2 High 2): OPEN MIGRATION NOTE, reproduced here and not fixed (no deletion of point
// marks is authorized). The same step-0 seed as the 'u2' row above, then a REAL downgrade to 13 on the file as 1.0.25 left it (schema.ts
// downgradeMemorySchema: the 14->13 step runs before any 'down' phase, so the certificate keeps its u2 place) and the re-upgrade at the next open.
// The 'down'/prev row above is a synthetic place, kept as the control and never counted as this conversion. Here the conversion writes an explicit
// line mark for every generated line under the still-unbounded range (deny-rule-migrate.ts lineFromRange) and the re-upgrade keeps a bulk's rows.
// Asserted: the conversion happened, and the forgotten line and its copy stay withheld after activation and after one more reopen (fail-closed).
// Reported, not asserted: the clean later reply's original and copy (M18-MIGRATION-NOTE lines), for MAIN's migration placement.
it("M18d W1: a 1.0.25 U2 step-0 seed through a real downgrade to 13 and the re-upgrade keeps the forgotten line and its copy withheld and shows the clean later reply and its copy again", () => {
  mirroredReply();
  const dax = { botId: "dax", name: "Dax", color: "#000" };
  const forgetAt = Date.now() + 1_000;
  insertMessage("dax-direct", { id: "m-ask", role: "user", kind: "text", text: "And rows 87-90?", at: forgetAt + 1_000 });
  writtenWithReceipts("dax-direct", "dax", [], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 2_000, parentId: "m-ask", from: dax }));
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 3_000, from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  const record = chunkOf("message:dax-direct:m-original");
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t0-record", "record", record.id, forgetAt);
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  const R = transaction(tx => { const R = openBulkRevoke(tx, "upgrade-seed", false); commitRevoke(tx, { kind: "memory", ref: { kind: "record", id: record.id }, cause: "forget" }, { into: R }); return R; });
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "record", id: record.id, version: record.version }));
  const top = Number((database().prepare("SELECT max(rowid) AS r FROM messages").get() as { r: number }).r);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor=?,done=0 WHERE id=1").run(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed: [0, "t0-record"], bulk: [R, 0] }));
  const later = Number(lineOf(database(), "dax-direct", "m-later")!.lsn);
  // the real conversion: the file is 13, the certificate keeps its u2 place, the clean later line has an explicit 1.0.22 mark of the seed's bulk
  downgradeMemorySchema(database(), 13);
  expect(database().prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()).toEqual({ v: 13 });
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "u2" });
  expect(database().prepare("SELECT count(*) AS n FROM memory_deny_line WHERE thread_id='dax-direct' AND lsn=? AND revoke_id=?").get(later, R)).toEqual({ n: 1 });
  // the re-upgrade at the next open, U2 resumes and activates its bulk
  closeDatabase(); database();
  // W4 (H1): the materialised mark left R for the holding id the open names in the cursor, and still withholds until activation
  const hold = (JSON.parse(String((database().prepare("SELECT cursor FROM memory_lineage_cert WHERE id=1").get() as { cursor: string }).cursor)) as { hold?: number[] }).hold ?? [];
  const keptUnderR = database().prepare("SELECT count(*) AS n FROM memory_deny_point WHERE thread_id='dax-direct' AND lsn=? AND revoke_id=?").get(later, R);
  const keptUnderHold = database().prepare(`SELECT count(*) AS n FROM memory_deny_point WHERE thread_id='dax-direct' AND lsn=? AND revoke_id IN (${hold.map(Number).join(",") || "NULL"})`).get(later);
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_TURN_READER).get("m-later")!.state).not.toBe("shown");
  drainToDone(); // U2 resumes at the source forget, seeds the rest and activates its bulk
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  for (const pass of ["activated", "reopened"]) {
    if (pass === "reopened") { closeDatabase(); database(); }
    expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
    // P2 (M18d): the clean later reply and its copy no forget covers are shown again, in the chat and to bots
    expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("shown");
    expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
    expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later")).toBe(false);
  }
  // W4 (read after the behaviour, so the base run goes RED at m-later): the reopen moved the mark from R to the holding id in the cursor
  expect([keptUnderR, keptUnderHold]).toEqual([{ n: 0 }, { n: 1 }]);
});
// M18d T6b (DESIGN-M18d v5.2, Sean D1-D5 :33222): the open's settle of a 1.0.25 step-0 seed fails where it writes the holding job (revoke-commit.ts
// settleIn, after restartSeedStepZero moved the cursor), so the real settle throws and rolls back whole at the real open. (A trigger in the file
// cannot be used: the memory schema check sets memory aside for any unknown trigger, on base as well.)
const settleFails = (on: boolean) => setSettleFaultForTest(on ? () => { throw new Error("T6B_TEST: settle fault"); } : null);
afterEach(() => settleFails(false));
const certPlace = () => database().prepare("SELECT phase,cursor,ready FROM memory_lineage_cert WHERE id=1").get();
const inspectCopyRecord = () => { const record = chunkOf("message:pair-chat:m-copy"); return memoryOwnerRoute("/api/memory/action", { action: "inspect", id: record.id, version: record.version }, ownerMemoryTicket(), roster); };
/** Drains the backfill to its end; a blocked slice (M18d F2) fails here instead of spinning. */
function drainToDone(): void { for (let i = 0; i < 10_000; i++) { const step = lineageBackfillSlice(database()); if (step.blocked) throw new Error("backfill blocked"); if (!step.more) return; } throw new Error("drain did not end"); }
function drainUntilBlocked(): void { for (let i = 0; i < 1000; i++) { const step = lineageBackfillSlice(database()); if (!step.more || step.blocked) return; } throw new Error("drain did not end"); }
it.each([1, 10])("M18d W-T6b: a failed settle sets memory aside for the run, moves no slice of the seed and refuses the Memory page (%i forgotten records)", async n => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  for (let i = 1; i < n; i++) database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,'record',?,NULL,0,'owner-forget',?)").run(`t0-extra-${i}`, `gone-${i}`, Date.now());
  settleFails(true);
  const messagesBefore = database().prepare("SELECT count(*) AS n FROM messages").get();
  const denyRows = () => database().prepare("SELECT (SELECT count(*) FROM memory_deny_point)||':'||(SELECT count(*) FROM memory_deny_object)||':'||(SELECT count(*) FROM memory_revoke_jobs) AS n").get();
  const place = certPlace(), rowsBefore = denyRows();
  closeDatabase(); database();
  // the owner's own turn recalls nothing this run (repository.ts memoryState under the hold): m-copy's own source and record are not served
  expect(memoryState().mode).toBe("paused");
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  expect(database().prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE root LIKE '%reseed-hold%'").get()).toEqual({ n: 0 });
  expect(database().prepare("SELECT count(*) AS n FROM messages").get()).toEqual(messagesBefore);
  // the settle rolled back whole: the seed's place and every deny row are as 1.0.25 left them
  expect([certPlace(), denyRows()]).toEqual([place, rowsBefore]);
  // F2: no slice moves the unsettled seed: the place stays where 1.0.25 left it, the copy line keeps reading "checking"
  drainUntilBlocked();
  expect(certPlace()).toEqual(place);
  expect(readCopy("m-copy", OWNER_TURN_READER)).not.toBe("shown");
  // F3: the Memory page refuses to hand back m-copy's record under the hold
  await expect(inspectCopyRecord()).rejects.toMatchObject({ status: 409, code: "MEMORY_HELD" });
  // the next open whose settle succeeds takes the step-0 reset as if nothing had failed (W-T6b-restart)
  settleFails(false);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
  drainToDone(); // the reseed and the activation
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  expect(ownTurnReads("m-copy-later")).toEqual(["shown", "shown"]);
});
it("M18d W-T6b-wake: a failed wake install on the same open keeps the open hold", async () => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  settleFails(true);
  closeDatabase();
  setWakeInstallFaultForTest(() => { throw new Error("wake fault"); });
  try {
    database();
    expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
    await expect(inspectCopyRecord()).rejects.toMatchObject({ status: 409, code: "MEMORY_HELD" });
  } finally { setWakeInstallFaultForTest(null); }
});
it("M18d C1/C2: a successful settle and a file with nothing owed set no hold", () => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
  drainToDone(); // reseed
  settleFails(true);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
});
it("M18d C3: a busy lock met by the settle ends the start (it is not memory to set aside); the next start settles", () => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  closeDatabase();
  setSettleFaultForTest(() => { throw new DatabaseBusyError("settle", 0); });
  expect(() => database()).toThrow(DatabaseBusyError);
  settleFails(false);
  database();
  expect(memoryHoldCode()).toBeNull();
  expect(database().prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE root LIKE '%reseed-hold%'").get()).toEqual({ n: 1 });
});
it.each([
  ["low disk", () => Object.assign(new Error("database or disk is full"), { errcode: 13 })],
  ["the disk floor", () => new DiskFloorRefusal("disk-floor")],
])("M18d C3, 1.0.27: %s met by the settle sets memory aside whole, says why and makes no copy; the next start with room settles", (_name, fault) => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  const reseedHolds = () => database().prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE root LIKE '%reseed-hold%'").get();
  const before = certPlace();
  closeDatabase();
  setSettleFaultForTest(() => { throw fault(); });
  database();
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  expect(memoryOpenHoldMessage()).toBe(MEMORY_OPEN_HOLD_MESSAGE_DISK);
  expect(existsSync(join(DATA_DIR, RESCUE_MARKER))).toBe(false); // nothing is damaged, and a copy needs the room that is missing
  expect([certPlace(), reseedHolds()]).toEqual([before, { n: 0 }]); // the settle is undone whole
  settleFails(false);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
  expect(reseedHolds()).toEqual({ n: 1 });
});
it("M18d W-T6b-F3: a failed settle makes the rescue copy, the Memory page stays refused under an integrity hold too, and the owner's forget still runs", async () => {
  seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]);
  const marker = join(DATA_DIR, RESCUE_MARKER);
  expect(existsSync(marker)).toBe(false);
  settleFails(true);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  // D3: the writable start that sets memory aside makes the rescue copy, as a failed migration does
  expect(existsSync(marker)).toBe(true);
  expect((JSON.parse(readFileSync(marker, "utf8")) as { state?: string }).state).toBe("complete");
  // Opus self-review H-1: an integrity hold read first (memory-gate.ts memoryHeldCode) must not hide the open hold from the Memory page
  setIntegrityFlags(database(), { hold: "M18D_TEST_INTEGRITY" });
  await expect(inspectCopyRecord()).rejects.toMatchObject({ status: 409, code: "MEMORY_HELD" });
  setIntegrityFlags(database(), { hold: null });
  // DECISIONS D-F3: a forget only hides more, so the owner's forget runs under the open hold
  const source = "message:pair-chat:m-copy-later";
  await expect(memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id: source }, ownerMemoryTicket(), roster)).resolves.toBeDefined();
  expect(database().prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(source)).toEqual({ n: 1 });
  rmSync(String((JSON.parse(readFileSync(marker, "utf8")) as { path?: string }).path || join(DATA_DIR, "no-rescue-copy")), { recursive: true, force: true });
});
// RESCUEWORDS-1027 (Astra on 31d660c020): the 13 -> 16 migration deletes the leftover views itself and SUCCEEDS, and
// its erased pages stand only in the log when the settle fails. The rescue copy is the raw file: it is made only once that log is folded in.
// With another program reading the file the fold cannot end: no copy, the copy is owed, and the next good start (memory on) makes it.
it.each(["free", "held"] as const)("W-RESCUE-SETTLE a format 13 file with a forgotten word in its leftover views, migrated, then the settle fails (file %s): no rescue copy holds the word", async other => {
  const ghost = "zimtquarkel", file = join(DATA_DIR, "messages.db"), marker = join(DATA_DIR, RESCUE_MARKER), folders: string[] = [];
  const copy = () => { const path = (JSON.parse(readFileSync(marker, "utf8")) as { path: string | null }).path; if (path && !folders.includes(path)) folders.push(path); return path; };
  const holding = (dir: string) => readdirSync(dir).filter(name => readFileSync(join(dir, name)).includes(ghost));
  const version = () => Number(database().prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()!.v), now = (seedStoppedInStepZero(STEP0_SEED_PHASES[0][1]), version());
  const chats = Number(database().prepare("SELECT count(*) AS n FROM messages").get()!.n);
  console.log("ROW seeded " + JSON.stringify({ jobs: database().prepare("SELECT revoke_id,kind,state,phase FROM memory_revoke_jobs").all(), cert: database().prepare("SELECT * FROM memory_lineage_cert").all() }));
  downgradeMemorySchema(database(), 13);
  (globalThis as { rowOpen?: boolean }).rowOpen = true;
  closeDatabase(); await stopWalMaintenance(); closeDatabase();
  if (Number(process.env.ROW_WAIT)) { await new Promise(done => setTimeout(done, Number(process.env.ROW_WAIT))); closeDatabase(); await stopWalMaintenance(); closeDatabase(); }
  { const look = new DatabaseSync(file, { readOnly: true }); console.log("ROW stepped-back " + JSON.stringify(look.prepare("SELECT schema_version AS v FROM memory_meta").get())); look.close(); }
  delete (globalThis as { rowOpen?: boolean }).rowOpen;
  const raw = new DatabaseSync(file, { timeout: 10_000 });
  ensureRecallViewSchema(raw, { purge: false }); // this build's step back takes the view tables along, a 1.0.22 file has them
  raw.exec("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture-view','g1',0,0,'ready',1,'d',0,0)");
  raw.prepare("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1',?,1,'fixture-gone',1)").run(ghost);
  raw.exec("DELETE FROM transcript_index_state WHERE name='recall_views_1022'; PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  expect(readFileSync(file).includes(ghost), "fixture: the word is in the file before the start").toBe(true);
  { const look = new DatabaseSync(file, { readOnly: true }); try { console.log("ROW before " + JSON.stringify({ jobs: look.prepare("SELECT revoke_id,kind,state,phase,substr(root,1,160) AS root FROM memory_revoke_jobs").all(), cert: look.prepare("SELECT * FROM memory_lineage_cert").all(), pending: look.prepare("SELECT count(*) AS n FROM memory_deny_pending").get(), frontier: look.prepare("SELECT count(*) AS n FROM memory_revoke_frontier").get(), version: look.prepare("SELECT schema_version AS v FROM memory_meta").get() })); } catch (error) { console.log("ROW before " + String(error)); } finally { look.close(); } }
  const reader = other === "held" ? new DatabaseSync(file, { readOnly: true }) : null;
  reader?.exec("BEGIN"); reader?.prepare("SELECT count(*) FROM memory_meta").get();
  settleFails(true); setRecallCopyWaitForTest(50);
  try {
    try { database(); } finally { reader?.close(); }
    { const look = new DatabaseSync(file, { readOnly: true }); try { console.log("ROW after " + JSON.stringify({ jobs: look.prepare("SELECT revoke_id,kind,state,phase,substr(root,1,160) AS root FROM memory_revoke_jobs").all(), cert: look.prepare("SELECT * FROM memory_lineage_cert").all(), pending: look.prepare("SELECT count(*) AS n FROM memory_deny_pending").get(), frontier: look.prepare("SELECT count(*) AS n FROM memory_revoke_frontier").get(), version: look.prepare("SELECT schema_version AS v FROM memory_meta").get() })); } catch (error) { console.log("ROW after " + String(error)); } finally { look.close(); } }
    expect({ version: version(), hold: memoryHoldCode() }, "fixture: the migration succeeded, the settle set memory aside").toEqual({ version: now, hold: MEMORY_OPEN_HOLD });
    if (other === "held") {
      expect(copy(), "W-RESCUE-SETTLE held: no copy in this start").toBeNull();
      expect(JSON.parse(readFileSync(marker, "utf8")), "W-RESCUE-SETTLE held: the copy is owed").toMatchObject({ owed: true });
      expect(memoryOpenHoldMessage(), "W-RESCUE-SETTLE held: the true reason").toBe(MEMORY_OPEN_HOLD_MESSAGE_HELD);
      settleFails(false);
      closeDatabase(); await stopWalMaintenance(); closeDatabase(); database();
      expect(memoryHoldCode(), "fixture: a good start").toBeNull();
    } else expect(memoryOpenHoldMessage()).toBe(MEMORY_OPEN_HOLD_MESSAGE);
    const made = copy();
    expect(made, "W-RESCUE-SETTLE the copy is made").not.toBeNull();
    expect(JSON.parse(readFileSync(marker, "utf8")), "W-RESCUE-SETTLE the copy is complete").toMatchObject({ state: "complete" });
    expect(holding(made!), "W-RESCUE-SETTLE files of the rescue copy that hold the forgotten word").toEqual([]);
    const kept = new DatabaseSync(join(made!, "messages.db"));
    try { expect(kept.prepare("SELECT count(*) AS n FROM messages").get()!.n, "W-RESCUE-SETTLE the chats are in it").toBe(chats); } finally { kept.close(); }
    settleFails(false);
    closeDatabase(); database();
    expect(copy(), "W-RESCUE-SETTLE made once").toBe(made);
  } finally { setRecallCopyWaitForTest(); closeDatabase(); for (const path of folders) removeTempDirSync(path); }
});
/** W1's file: a 1.0.25 U2 step-0 seed with a clean later reply and its copy, through a real downgrade to 13 (the re-upgrade runs at the next open). */
/** The W1 file as 1.0.25 left it: a U2 seed's bulk R holding the forgotten record's root, its walk queued, no row for any copy in the other
 * chat, the cursor at the record. Returns R. With `realSeed`, no bulk yet: the certificate is at the start of U2 and the real seed runs. */
function seedU2Fixture(realSeed = false, beforeForget?: () => void): number {
  mirroredReply();
  beforeForget?.();
  const dax = { botId: "dax", name: "Dax", color: "#000" };
  const forgetAt = Date.now() + 1_000;
  insertMessage("dax-direct", { id: "m-ask", role: "user", kind: "text", text: "And rows 87-90?", at: forgetAt + 1_000 });
  writtenWithReceipts("dax-direct", "dax", [], () => insertMessage("dax-direct", { id: "m-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 2_000, parentId: "m-ask", from: dax }));
  captured("dax-direct", "m-later", "dax", "Rows 87-90 follow on the 30th.");
  insertMessage("pair-chat", { id: "m-copy-later", role: "bot", kind: "text", text: "Rows 87-90 follow on the 30th.", at: forgetAt + 3_000, from: dax, copyOf: { threadId: "dax-direct", messageIds: ["m-later"] } });
  captured("pair-chat", "m-copy-later", "dax", "Rows 87-90 follow on the 30th.");
  const record = chunkOf("message:dax-direct:m-original");
  const tomb = database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,?,?,NULL,0,'owner-forget',?)");
  tomb.run("t0-record", "record", record.id, forgetAt);
  tomb.run("t1-source", "source", "message:dax-direct:m-original", forgetAt);
  const top = Number((database().prepare("SELECT max(rowid) AS r FROM messages").get() as { r: number }).r);
  if (realSeed) { database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor=?,done=0 WHERE id=1").run(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed: [0, ""] })); return 0; }
  const R = transaction(tx => { const R = openBulkRevoke(tx, "upgrade-seed", false); commitRevoke(tx, { kind: "memory", ref: { kind: "record", id: record.id }, cause: "forget" }, { into: R }); return R; });
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(R);
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "record", id: record.id, version: record.version }));
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor=?,done=0 WHERE id=1").run(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed: [0, "t0-record"], bulk: [R, 0] }));
  return R;
}
function seedThroughRealDowngrade(beforeForget?: () => void): void {
  seedU2Fixture(false, beforeForget);
  downgradeMemorySchema(database(), 13);
}
/** A second source anchored at the forgotten line (no tombstone of its own) and a record resting on it: only the forget's point at that
 * line denies the record, since a range's start is exclusive to every reader (deny-rule.ts evidenceRevokesSql) */
function noteOnOriginal(): void {
  const text = "Vendor note: rows 83-86 confirmed.";
  captureSource(database(), { id: "note:dax-direct:m-original", threadId: "dax-direct", messageId: "m-original", kind: "text", speaker: "dax", outcome: "recorded", text });
  const id = saveMemoryCandidate(text, [{ sourceId: "note:dax-direct:m-original", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], "k-note", access("dax", "dax-direct"));
  database().prepare("UPDATE memory_records SET state='active' WHERE id=?").run(id);
}
const noteRecord = () => database().prepare("SELECT r.id,r.version FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version WHERE e.source_id='note:dax-direct:m-original'").get() as { id: string; version: number };
// W-T6b-down (DESIGN-M18d v5.2, Astra v4 BLOCK 1): the settle fails on the open that re-upgrades a downgraded file; no slice may move the seed
// before a good settle, or that settle no longer finds the step-0 place and the clean later reply stays withheld (v4's activation-only fence)
it("M18d W-T6b-down: a failed settle on the re-upgrade's open moves no slice of the downgraded seed, and the next good open shows the clean later reply again", () => {
  seedThroughRealDowngrade();
  settleFails(true);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  // zero-budget slices commit each unit, as the paced runner does on a large file: a fence that only stops the activation lets the seed move
  for (let i = 0; i < 1000; i++) { const step = lineageBackfillSlice(database(), { budgetMs: 0 }); if (!step.more || step.blocked) break; }
  settleFails(false);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
  drainToDone();
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state).toBe("shown");
  expect(denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
  expect(readCopy("m-copy-later", OWNER_READER)).toBe("shown");
});
/** The four W1 reads after the activation: the forgotten line and its copy withheld, the clean later reply and its copy shown. */
const fourReads = () => [
  denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, OWNER_READER).get("m-original")!.state,
  capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy") ? "withheld" : "shown",
  denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-later", author: "generated" }] }, OWNER_READER).get("m-later")!.state,
  readCopy("m-copy-later", OWNER_READER),
  capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy-later") ? "withheld" : "shown"];
const heldJobs = () => database().prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE json_extract(root,'$.cause')='reseed-hold'").get();
// M18d W3 (DESIGN-M18d v5.2, T2a): a downgrade to schema <= 9 interrupted while its down slice is at step 0 (zero budget: the root sets it
// writes, no withheldFromBots flag yet), then the 1.0.26 open: the open reads the seed's place from the down cursor's prev and the reseed
// resumes from it. The same four as W1, and step 0's memory_output_roots rows (lineage-backfill.ts step 0) do not withhold the later reply.
it.each([1, 10])("M18d W3: a downgrade to schema 9 stopped at its step 0 over a 1.0.25 step-0 seed, then the 1.0.26 open, shows the clean later reply and its copy and keeps the forgotten line withheld (%i forgotten records)", n => {
  seedU2Fixture();
  for (let i = 1; i < n; i++) database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,'record',?,NULL,0,'owner-forget',?)").run(`t0-extra-${i}`, `gone-${i}`, Date.now());
  expect(lineageDowngradeSlice(database(), { budgetMs: 0 })).toEqual({ done: false });
  const down = database().prepare("SELECT phase,cursor FROM memory_lineage_cert WHERE id=1").get() as { phase: string; cursor: string };
  expect([down.phase, (JSON.parse(down.cursor) as { step: number }).step]).toEqual(["down", 0]);
  expect(database().prepare("SELECT count(*) AS n FROM memory_output_roots WHERE thread_id='dax-direct' AND message_id='m-later'").get()).toEqual({ n: 1 });
  expect(database().prepare("SELECT count(*) AS n FROM messages WHERE json_extract(json,'$.withheldFromBots') IS NOT NULL").get()).toEqual({ n: 0 });
  closeDatabase(); database();
  drainToDone();
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  for (const pass of ["activated", "reopened"]) {
    if (pass === "reopened") { closeDatabase(); database(); }
    expect(fourReads(), pass).toEqual(["withheld", "withheld", "shown", "shown", "shown"]);
  }
});
// M18d W5 (DESIGN-M18d v5.2, T4): the real U2 seed stopped at step >= 1 (zero-budget slices: its source pass bounded the forgotten line's range
// and its record pass committed the record), then a real downgrade to 13 and the re-upgrade: the open does not set the seed back
// (revoke-commit.ts restartSeedStepZero returns false at step >= 1), no row moves to a holding job, and the clean later reply is shown
it.each([1, 10])("M18d W5: a U2 seed past step 0 through a real downgrade to 13 and the re-upgrade moves no row to a holding job and shows the clean later reply (%i forgotten records)", n => {
  seedU2Fixture(true);
  for (let i = 1; i < n; i++) database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,'record',?,NULL,0,'owner-forget',?)").run(`t0-extra-${i}`, `gone-${i}`, Date.now());
  const step = () => ((JSON.parse(String((database().prepare("SELECT cursor FROM memory_lineage_cert WHERE id=1").get() as { cursor: string }).cursor)) as { seed?: [number, string] }).seed ?? [0, ""])[0];
  for (let i = 0; i < 1000 && step() < 1; i++) { const slice = lineageBackfillSlice(database(), { budgetMs: 0 }); if (!slice.more || slice.blocked) break; }
  expect(step()).toBe(1);
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "u2" });
  // as 1.0.25 left it: the bulk's walk queued (this build never walks a non-fold seeding bulk, so the open's settle owes it)
  const R = ((JSON.parse(String((database().prepare("SELECT cursor FROM memory_lineage_cert WHERE id=1").get() as { cursor: string }).cursor)) as { bulk: [number, number] }).bulk)[0];
  const record = chunkOf("message:dax-direct:m-original");
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "record", id: record.id, version: record.version }));
  downgradeMemorySchema(database(), 13);
  closeDatabase(); database();
  expect(heldJobs()).toEqual({ n: 0 });
  drainToDone();
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(fourReads()).toEqual(["withheld", "withheld", "shown", "shown", "shown"]);
  expect(heldJobs()).toEqual({ n: 0 });
});
// M18d r77 Medium, the audience-class seed row (revoke-commit.ts settleIn: H takes R's reader class). A U2 seed opens its audience bulk only in
// its receipts pass (step 4, lineage-backfill.ts seedReceipts/commit), and the open sets a seed back only from step 0 (restartSeedStepZero), so
// an audience seed never reaches the holding id: the real seed of a revoked receipt, stopped with its walk queued, then the 1.0.26 open, moves no
// row to a holding job and keeps the receipt's line and its copy an audience hold only: withheld from another bot, shown to the owner
it("M18d audience seed: a 1.0.25 U2 seed of a revoked receipt, stopped with its walk queued, then the open, moves no row to a holding job and keeps the line and its copy withheld from another bot only", () => {
  mirroredReply();
  database().prepare("UPDATE memory_disclosures SET state='revoked' WHERE bundle_id='b-task'").run();
  const top = Number((database().prepare("SELECT max(rowid) AS r FROM messages").get() as { r: number }).r);
  database().prepare("UPDATE memory_lineage_cert SET phase='u2',ready=0,cursor=?,done=0 WHERE id=1").run(JSON.stringify({ off: top + 2, top, low: 1, rowid: top, seed: [0, ""] }));
  const cursor = () => JSON.parse(String((database().prepare("SELECT cursor FROM memory_lineage_cert WHERE id=1").get() as { cursor: string }).cursor)) as { seed?: [number, string]; bulk?: [number, number] };
  for (let i = 0; i < 1000 && !(cursor().bulk ?? [0, 0])[1]; i++) { const slice = lineageBackfillSlice(database(), { budgetMs: 0 }); if (!slice.more || slice.blocked) break; }
  const A = (cursor().bulk ?? [0, 0])[1];
  expect(A).toBeGreaterThan(0);
  expect(cursor().seed![0]).toBe(4); // the audience bulk exists only from the receipts pass on, never at step 0
  expect(database().prepare("SELECT 1 AS x FROM memory_revoke_audience WHERE revoke_id=?").get(A)).toEqual({ x: 1 });
  // as 1.0.25 left it: no row for the copy in the other chat, the receipt's walk queued
  database().prepare("DELETE FROM memory_deny_point WHERE revoke_id=? AND thread_id='pair-chat'").run(A);
  database().prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(A, JSON.stringify({ kind: "receipt", bundleId: "b-task" }));
  closeDatabase(); database();
  expect(heldJobs()).toEqual({ n: 0 });
  const lineAndCopy = (reader: LineageReader) => [denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, reader).get("m-original")!.state, readCopy("m-copy", reader)];
  for (const pass of ["opened", "activated"]) {
    if (pass === "activated") drainToDone();
    expect(lineAndCopy(audienceReader()), pass).toEqual(["withheld", "withheld"]);
    // until the activation the seed's window holds every reader at "checking" (fail closed); after it the owner reads both shown
    expect(lineAndCopy(OWNER_READER), pass).toEqual(pass === "opened" ? ["checking", "checking"] : ["shown", "shown"]);
  }
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(heldJobs()).toEqual({ n: 0 });
});
// M18d W6 (DESIGN-M18d v5.2, T2b, documents the PARKED case): a downgrade to schema <= 9 whose marking ran to the end (interrupted before its
// tables drop) flagged the clean later reply withheldFromBots (lineage-backfill.ts lineageDowngradeSlice) and nothing tells that flag from a
// hide, so the 1.0.26 open and the reseed keep it withheld: fail closed (P2 not delivered), the forgotten line and its copy withheld
it.each([1, 10])("M18d W6: a downgrade to schema 9 whose marking finished over a 1.0.25 step-0 seed, then the 1.0.26 open, fails closed: the forgotten line, its copy and the later reply stay withheld (%i forgotten records)", n => {
  seedU2Fixture();
  for (let i = 1; i < n; i++) database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,'record',?,NULL,0,'owner-forget',?)").run(`t0-extra-${i}`, `gone-${i}`, Date.now());
  for (let i = 0; i < 1000; i++) if (lineageDowngradeSlice(database(), { budgetMs: 0 }).done) break;
  expect(lineageDowngradeMarked(database())).toBe(true);
  expect(database().prepare("SELECT count(*) AS n FROM messages WHERE thread_id='dax-direct' AND id='m-later' AND json_extract(json,'$.withheldFromBots') IS NOT NULL").get()).toEqual({ n: 1 });
  closeDatabase(); database();
  drainToDone();
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  const [original, copy, later] = fourReads();
  expect([original, copy]).toEqual(["withheld", "withheld"]);
  expect(later).not.toBe("shown");
});
// M18d W-T6b-src (DESIGN-M18d v5.2, Astra v4 NOTE; NOFENCE): a 1.0.25 seed that had already committed the source forget, so no slice of it
// writes the forgotten line's copy row again. The open's settle fails: no slice may move that seed, or its activation ends the window the
// copy line reads "checking" under and the copy is shown to the owner's own turn. The line read comes first, so the base run fails there.
it("M18d W-T6b-src: a failed settle moves no slice of a seed past its source forget, so the forgotten line's copy is not shown before a good open", () => {
  mirroredReply();
  database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES('t0-source','source','message:dax-direct:m-original',NULL,0,'owner-forget',?)").run(Date.now() + 1_000);
  const R = olderBuildU2Seed("upgrade-seed", "m-original", [0, "t0-source"]);
  settleFails(true);
  closeDatabase(); database();
  drainUntilBlocked();
  expect(readCopy("m-copy", OWNER_TURN_READER)).not.toBe("shown");
  expect(seedState(R)).toEqual({ state: "seeding" });
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  settleFails(false);
  closeDatabase(); database();
  expect(memoryHoldCode()).toBeNull();
  drainToDone();
  expect(seedState(R)).toEqual({ state: "done" });
  expect(readCopy("m-copy", OWNER_TURN_READER)).toBe("withheld");
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
});
// M18d W2 (DESIGN-M18d v5.2 WITNESSES, T1 P1 at every moment; guard for H1, proven by its mutants DELETE-AT-RESET, NOCOPIES, WRONG-CLASS):
// the real downgrade fixture, the re-upgrade's open, then zero-budget slices. Until the activation, at every slice boundary, the forgotten line,
// its copy, the forgotten record and a record resting on a second source at the forgotten line (denied by the moved point only, the
// DELETE-AT-RESET read) are not shown to an audience reader, to the owner's own turn (no windows) or to a prepared ref; the copy's own
// captured source and record are not shown to the owner's own turn before the first slice and after a second open
it.each([1, 10])("M18d W2: from the re-upgrade's open to the activation the forgotten line, its copy and their records stay withheld from every reader at every slice boundary (%i forgotten records)", n => {
  seedThroughRealDowngrade(noteOnOriginal);
  for (let i = 1; i < n; i++) database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES(?,'record',?,NULL,0,'owner-forget',?)").run(`t0-extra-${i}`, `gone-${i}`, Date.now());
  closeDatabase(); database();
  const record = chunkOf("message:dax-direct:m-original"), copyRecord = chunkOf("message:pair-chat:m-copy"), note = noteRecord();
  const memoryRefs = [{ kind: "record" as const, id: record.id, version: record.version }, { kind: "record" as const, id: copyRecord.id, version: copyRecord.version }, { kind: "record" as const, id: note.id, version: note.version }];
  const label = (id: string) => id === record.id ? "record" : id === note.id ? "note record" : "copy record";
  const reads = () => {
    const out: string[] = [];
    for (const [name, reader] of [["audience", audienceReader()], ["own turn", OWNER_TURN_READER]] as Array<[string, LineageReader]>) {
      out.push(`${name} m-original ${denyLookup(database(), { threadId: "dax-direct", lines: [{ messageId: "m-original", author: "generated" }] }, reader).get("m-original")!.state}`);
      out.push(`${name} m-copy ${readCopy("m-copy", reader)}`);
      const verdicts = memoryLookup(database(), memoryRefs, reader);
      for (const ref of memoryRefs) out.push(`${name} ${label(ref.id)} ${verdicts.get(memoryRefKey(ref))!.state}`);
    }
    const window: PreparedWindow = { reader: OWNER_READER, generation: denyGeneration(database()), identity: preparedWindowIdentity(database()), memoryKeys: new Set(memoryRefs.map(memoryRefKey)), open: true };
    for (const ref of memoryRefs) out.push(`prepared ${label(ref.id)} ${refsLookup(database(), [{ kind: "memory", ref }], OWNER_READER, true, window).state}`);
    return out.filter(line => line.endsWith(" shown"));
  };
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  expect(reads()).toEqual([]);
  closeDatabase(); database();
  expect(ownTurnReads("m-copy")).not.toContain("shown");
  let slices = 0;
  for (; slices < 1000; slices++) {
    expect(reads(), `slice boundary ${slices}`).toEqual([]);
    const step = lineageBackfillSlice(database(), { budgetMs: 0 });
    if (step.blocked) throw new Error("backfill blocked");
    if (!step.more) break;
  }
  expect(database().prepare("SELECT phase FROM memory_lineage_cert WHERE id=1").get()).toEqual({ phase: "done" });
  expect(slices).toBeGreaterThan(1);
  expect(reads()).toEqual([]);
  expect(ownTurnReads("m-copy")).not.toContain("shown");
});
// guard (r68, not a base witness): the open writes no copy rows for a seed stopped in step 0, so the seed must commit the forgets it had
// already passed again: a source forget a 1.0.25 seed committed before it stopped still withholds the forgotten line's copy
it("gap 2 P1 copies guard: a 1.0.25 U2 seed stopped just after a source forget withholds that line's copy once U2 resumes and activates", () => {
  mirroredReply();
  database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,epoch,reason,created_at) VALUES('t0-source','source','message:dax-direct:m-original',NULL,0,'owner-forget',?)").run(Date.now() + 1_000);
  const R = olderBuildU2Seed("upgrade-seed", "m-original", [0, "t0-source"]);
  closeDatabase(); database();
  while (lineageBackfillSlice(database()).more) { /* U2 resumes in step 0, seeds the rest and activates its bulk */ }
  expect(seedState(R)).toEqual({ state: "done" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(true);
});
// guard (self-review M2, not a base witness): a copy of a line BEFORE the forgotten one is not under its range and stays shown
it("gap 2 P1 range copy guard: forgetting a later line leaves a copy of an earlier line shown", () => {
  mirroredBoth();
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "message:dax-direct:m-later" });
  expect(capturedMessageWithheld(LineageAllowance.tool(1_000_000_000), "pair-chat", "m-copy")).toBe(false);
});

// Astra P1 audit #3: the owner rewrites a pinned note that rested on a
// withheld reply in their own words. The new version is theirs, not the
// reply's: it is handed over.
it("P1: an owner's correction of a pin resting on a withheld reply is delivered", async () => {
  const { record } = daxRoomReply();
  const pinned = pinOnReply();
  forget(record);
  expect((await buildMemoryBundle("", access("finch", "closing-chat"), nothing, {allowance: LineageAllowance.tool()})).withheldPins).toEqual([{ id: pinned, version: version(pinned) }]);
  const next = correctMemory(ownerMemoryTicket(), pinned, version(pinned), "The invoices go out on Monday.");
  const bundle = await buildMemoryBundle("", access("finch", "closing-chat"), nothing, {allowance: LineageAllowance.tool()});
  expect(bundle.text).toContain("Monday");
  expect(bundle.text).not.toContain("83-86");
  expect(bundle.pinned.map(r => [r.id, r.version])).toEqual([[pinned, next]]);
  expect(bundle.withheldPins).toBeUndefined();
});

// Astra P1 audit #4: pins left out do not count toward the handle limit.
// 1.0.26 q1026-memtestflakes (a): its own budget. It needs MEMORY_HANDLE_LIMIT + 1 pins (the limit is fixed, so no smaller
// fixture reaches the assertion), and they never fit the capped pin share (pinBudget), so the first bundle trims about 750 of
// them one at a time, re-rendering the rest each pass (bundle.ts over-budget loop): 40 s on an idle runner, a 58 s median
// under parallel load, past the suite's 45 s. Measured, not guessed; the trimming cost is reported to MAIN separately.
it("P1: pins left out do not count toward the pin limit", { timeout: 150_000 }, async () => {
  const { record } = daxRoomReply();
  const a = access("finch", "closing-chat");
  // The pins are set up in one transaction (each save nests in it): as one
  // commit apiece they cost a disk flush each, past 20 s on a GitHub Windows runner.
  transaction(() => {
    for (let i = 0; i <= MEMORY_HANDLE_LIMIT; i++) {
      const id = saveMemoryCandidate(`Rows 83-86, note ${i}.`, [{ sourceId: "message:closing-chat:m-dax", revision: 1, startByte: 0, endByte: Buffer.byteLength(REPLY) }], `k-many-${i}`, a);
      database().prepare("UPDATE memory_records SET state='active',owner_pinned=1 WHERE id=?").run(id);
    }
  });
  // 1.0.4: more pins than handles leaves the trailing ones out; the turn runs.
  const over = await buildMemoryBundle("", access("finch", "closing-chat"), nothing, {allowance: LineageAllowance.tool()});
  expect(over.droppedPins?.length).toBeGreaterThanOrEqual(1);
  forget(record);
  const bundle = await buildMemoryBundle("", access("finch", "closing-chat"), nothing, {allowance: LineageAllowance.tool()});
  expect(bundle.text).toBe("");
  expect(bundle.withheldPins).toHaveLength(MEMORY_HANDLE_LIMIT + 1);
});

// Astra r2 #6: a reply made with only the owner's corrected note stays visible.
it("P1: a reply made with the owner's corrected note is not withheld for the old version's reply", () => {
  const { record } = daxRoomReply();
  const pinned = pinOnReply();
  forget(record);
  const next = correctMemory(ownerMemoryTicket(), pinned, version(pinned), "The invoices go out on Monday.");
  disclose("b-corrected", "closing-chat", [{ id: pinned, version: next }], ["m-finch-corrected"]);
  captured("closing-chat", "m-finch-corrected", "finch", "The invoices go out on Monday.");
  expect([...roomReplayWithheld(LineageAllowance.tool(), "closing-chat", [{ id: "m-finch-corrected" }])]).toEqual([]);
});

// Astra r3 #2: an approved copy of a candidate, then rewritten by the owner:
// a reply made with only the owner's words is not withheld for the candidate.
it("P1: a reply made with an owner's rewrite of an approved copy stays visible", () => {
  reconcileMemoryRoster(roster);
  const a = access("finch", "closing-chat");
  captured("closing-chat", "m-seed", "owner", "Rows 83-86 went out on the 26th.");
  const candidate = saveMemoryCandidate("Rows 83-86 went out on the 26th.", [{ sourceId: "message:closing-chat:m-seed", revision: 1, startByte: 0, endByte: Buffer.byteLength("Rows 83-86 went out on the 26th.") }], "k-candidate", a);
  const scope = (database().prepare("SELECT scope_id FROM memory_records WHERE id=?").get(candidate) as { scope_id: string }).scope_id;
  database().prepare("INSERT INTO memory_records VALUES('shared-copy',1,?,'fact','Rows 83-86 went out on the 26th.','owner-statement','active',0,?,NULL,NULL,?)").run(scope, Date.now(), Date.now());
  database().prepare("INSERT INTO memory_derivations VALUES(?,?,'shared-copy',1)").run(candidate, version(candidate));
  expect((database().prepare("SELECT state FROM memory_records WHERE id=?").get(candidate) as { state: string }).state).toBe("candidate");
  const next = correctMemory(ownerMemoryTicket(), "shared-copy", 1, "The invoices go out on Monday.");
  disclose("b-rewrite", "closing-chat", [{ id: "shared-copy", version: next }], ["m-finch-rewrite"]);
  captured("closing-chat", "m-finch-rewrite", "finch", "The invoices go out on Monday.");
  expect([...roomReplayWithheld(LineageAllowance.tool(), "closing-chat", [{ id: "m-finch-rewrite" }])]).toEqual([]);
});

useOutsideStoreFixture();
