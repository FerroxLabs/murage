// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-landforget (H207c, worker-controller.ts indexTexts, the index acknowledgement's text fence). Consumers: the memory helper
// (worker.ts, its index batches) and the owner's record Forget (forget.ts -> memory-revocation.ts scrubForgottenSpans).
//
// H207c index race (OPUS review of 94937a9f49): a record Forget rewrites the text of a checkpoint quoting the kept message in its commit and
// asks it indexed again; an index batch already in flight with the checkpoint's old text was acknowledged afterwards and marked that version
// indexed, so the search index kept the forgotten words and nothing sent the scrubbed text.
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { forgetMemory } from "./forget.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));
const WORD = "fenwickstile";
const CHECKPOINT = "checkpoint:fixture-race:1", RECORD = "fixture-race-record";
type IndexMessage = { type?: string; requestId?: string; records?: Array<{ id: string; version: number; text: string; deleted: boolean }> };
/** What every helper of the run was sent (a helper may be started again during the run), and the held answer. */
const sentTexts: Array<{ id: string; text: string; owner: boolean }> = [];
let release: (() => void) | null = null, held = false, holdOwnerSaveOnly = false;
/** A helper that answers every index batch at once, except the first one carrying the checkpoint (with `holdOwnerSaveOnly`, the first owner-save
 *  batch carrying it, worker-controller.ts sendOwnerSaves): that answer waits for `release`. */
class Helper extends EventEmitter {
  connected = true; stderr = null;
  send = vi.fn((message: IndexMessage) => {
    if (message.type === "init") setTimeout(() => { this.emit("message", { type: "index-opening" }); this.emit("message", { type: "initialised" }); }, 0);
    if (message.type === "index") {
      const records = message.records ?? [], owner = controller !== undefined && message.requestId === Reflect.get(controller, "ownerSaveBatch");
      for (const row of records) sentTexts.push({ id: row.id, text: row.text, owner });
      const answer = () => this.emit("message", { type: "index-result", requestId: message.requestId, records: records.map(r => ({ id: r.id, version: r.version, deleted: r.deleted })), embeddingStatus: "indexed" });
      if (!held && records.some(r => r.id === CHECKPOINT) && (owner || !holdOwnerSaveOnly)) { held = true; release = answer; } else setTimeout(answer, 0);
    }
    return true;
  });
  kill() { this.crash(0); return true; } disconnect() { this.crash(0); }
  crash(code: number) { if (!this.connected) return; this.connected = false; this.emit("exit", code, null); }
}
let controller: MemoryWorkerController | undefined;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); ioBudget.resetAdmissionForFixture(); });
afterEach(async () => { await controller?.stop(); controller = undefined; closeDatabase(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("W-RACE an index batch in flight with a quoting checkpoint's old text, acknowledged after the record Forget, leaves the checkpoint to be indexed again without the words", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), message = "message:thread-a:m-race", text = `I like tea. My code word is ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-race", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  // a sibling memory keeps the message; the forgotten memory on the other bytes; the room's notes quoting the whole message (as consolidate.ts writes them)
  for (const [id, kind, words, start, end, status] of [["fixture-race-sibling", "fact", "The owner likes tea.", 0, 11, "indexed"], [RECORD, "fact", `The owner's code word is ${WORD}.`, 12, text.length, "indexed"],
    [CHECKPOINT, "checkpoint", `Working evidence; statements are not fulfilled commitments.\nOwner said (recorded): ${JSON.stringify(text)}`, 0, text.length, "pending"]] as const) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,?,?,'owner-statement','active',0,0)").run(id, scope, kind, words);
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
    db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,?,NULL)").run(id, status, status);
  }
  sentTexts.length = 0; release = null; held = false; holdOwnerSaveOnly = false;
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  vi.spyOn(ioBudget, "backgroundRoom").mockReturnValue(1 << 30);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  for (let minute = 0; minute < 40 && !release; minute++) await vi.advanceTimersByTimeAsync(60_000);
  expect(release, "fixture: the batch carrying the checkpoint is in flight").toBeTypeOf("function");
  expect(sentTexts.find(row => row.id === CHECKPOINT)!.text, "fixture: it was sent with the words").toContain(WORD);

  // the owner's Forget of the record commits while that batch is in flight (forget.ts: its commit scrubs the quoting checkpoint)
  forgetMemory(ownerMemoryTicket(), { kind: "record", id: RECORD });
  expect(String(db.prepare("SELECT text FROM memory_records WHERE id=?").get(CHECKPOINT)!.text), "fixture: the Forget's commit took the words out of the checkpoint").not.toContain(WORD);
  release!();
  await vi.advanceTimersByTimeAsync(10 * 60_000);

  // the behavioural assertion: what the index was last given for the checkpoint holds no forgotten words, and that is what its receipt says is indexed
  const last = sentTexts.filter(row => row.id === CHECKPOINT).at(-1)!.text;
  const receipt = String(db.prepare("SELECT lexical_status AS s FROM memory_projection_receipts WHERE record_id=?").get(CHECKPOINT)!.s);
  expect({ lastSentHoldsWord: last.includes(WORD), receipt }, "the checkpoint's index copy after the stale acknowledgement").toEqual({ lastSentHoldsWord: false, receipt: "indexed" });
});

// H207c owner-save send site (r6/r7 Opus NOTE): the owner's own save is indexed by its own batch (worker-controller.ts sendOwnerSaves, ahead of the
// tick's batches); that batch records the sent text digests the same way, so its stale acknowledgement is fenced too.
it("W-RACE-OWNERSAVE an owner-save batch in flight with a quoting checkpoint's old text, acknowledged after the record Forget, leaves the checkpoint to be indexed again without the words", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
  reconcileMemoryRoster({ bots: [{ id: "a", threadId: "thread-a" }], groups: [] }); setMemoryMode("capture");
  const db = database(), message = "message:thread-a:m-race-own", text = `I like tea. My code word is ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-race-own", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  for (const [id, kind, words, start, end, status] of [["fixture-race-sibling", "fact", "The owner likes tea.", 0, 11, "indexed"], [RECORD, "fact", `The owner's code word is ${WORD}.`, 12, text.length, "indexed"],
    [CHECKPOINT, "checkpoint", `Working evidence; statements are not fulfilled commitments.\nOwner said (recorded): ${JSON.stringify(text)}`, 0, text.length, "pending"]] as const) {
    db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,?,?,'owner-statement','active',0,0)").run(id, scope, kind, words);
    db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, message, rev, start, end);
    db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,?,NULL)").run(id, status, status);
  }
  sentTexts.length = 0; release = null; held = false; holdOwnerSaveOnly = true;
  vi.mocked(fork).mockImplementation(() => { const helper = new Helper(); setTimeout(() => helper.emit("message", { type: "ready" }), 0); return helper as unknown as ReturnType<typeof fork>; });
  vi.spyOn(ioBudget, "backgroundRoom").mockReturnValue(1 << 30);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  controller.indexOwnerSave(CHECKPOINT, 1);
  for (let minute = 0; minute < 40 && !release; minute++) await vi.advanceTimersByTimeAsync(60_000);
  expect(release, "fixture: the owner-save batch carrying the checkpoint is in flight").toBeTypeOf("function");
  expect(sentTexts.find(row => row.id === CHECKPOINT), "fixture: it was sent by the owner-save batch, with the words").toMatchObject({ owner: true, text: expect.stringContaining(WORD) });

  forgetMemory(ownerMemoryTicket(), { kind: "record", id: RECORD });
  expect(String(db.prepare("SELECT text FROM memory_records WHERE id=?").get(CHECKPOINT)!.text), "fixture: the Forget's commit took the words out of the checkpoint").not.toContain(WORD);
  release!();
  await vi.advanceTimersByTimeAsync(10 * 60_000);

  // the behavioural assertion: what the index was last given for the checkpoint holds no forgotten words, and that is what its receipt says is indexed
  const last = sentTexts.filter(row => row.id === CHECKPOINT).at(-1)!.text;
  const receipt = String(db.prepare("SELECT lexical_status AS s FROM memory_projection_receipts WHERE record_id=?").get(CHECKPOINT)!.s);
  expect({ lastSentHoldsWord: last.includes(WORD), receipt }, "the checkpoint's index copy after the stale owner-save acknowledgement").toEqual({ lastSentHoldsWord: false, receipt: "indexed" });
});
