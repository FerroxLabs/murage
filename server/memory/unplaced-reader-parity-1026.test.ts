// q1026-projmerge r3 (MAIN-RULING 2026-12-16T08:34:01Z (2)): portl5's unplaced-source arm (deny-rule.ts UNPLACED_RANGE) reads for every
// reader class, the receipt bookkeeping reader (deny-read.ts receiptBookkeepingVerdicts, positional=false) included. Fail closed there is
// accepted only if the owner's own read of a memory resting on an unplaced source is what it was on 72ea294e1b. This file drives the real
// revoke commit (revoke-commit.ts commitRevoke, then the marker drain) on lines with no lineage row and reads the source and the memory
// resting on it through every reader: the owner's own read (memoryLookup, the owner's turn), a shared (not-owner audience) read and the
// receipt bookkeeping read. The owner's rows are the verdicts 72ea294e1b gives for the same steps.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { captureSource } from "./capture.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { drainRevokeMarker } from "./memory-revocation.ts";
import { memoryLookup, receiptBookkeepingVerdicts } from "./deny-read.ts";
import { memoryRefKey, OWNER_TURN_READER, type LineageReader, type MemoryRef } from "./lineage-types.ts";

const threadId = "5d0c9a3e-3b1f-4c8e-9d2a-6f1b2c3d4e5f";
const roster = { bots: [{ id: "bot", threadId }], groups: [] };
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("capture"); });

function capture(text: string) {
  const id = `message:${threadId}:${randomUUID()}`, messageId = randomUUID();
  storeAnchorMessage(database(), threadId, messageId, text, "user");
  captureSource(database(), { id, threadId, messageId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const work = claimMemoryJob("unplaced-parity");
  if (!work) throw new Error("fixture did not claim a real capture job");
  publishMemoryWork(work, "unplaced-parity", captureWork(work));
  const record = database().prepare("SELECT r.id,r.version FROM memory_records r JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version WHERE r.kind='source' AND e.source_id=?").get(id)!;
  return { messageId, source: { kind: "source", id, version: work.revision } as MemoryRef, record: { kind: "record", id: String(record.id), version: Number(record.version) } as MemoryRef };
}
function forget(messageId: string) {
  database().prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots','forgotten') WHERE thread_id=? AND id=?").run(threadId, messageId);
  commitRevoke(database(), { kind: "line", threadId, messageIds: [messageId], cause: "forget" }); drainRevokeMarker(database());
}
const OWNER: LineageReader = { audience: null };
const SHARED: LineageReader = { audience: { owner: false, scopeIds: ["s-room"] } };
function reads(refs: { source: MemoryRef; record: MemoryRef }) {
  const one = (read: typeof memoryLookup, ref: MemoryRef, reader: LineageReader) => read(database(), [ref], reader).get(memoryRefKey(ref))?.state;
  return Object.fromEntries((["source", "record"] as const).map(kind => [kind, {
    owner: one(memoryLookup, refs[kind], OWNER),
    ownerTurn: one(memoryLookup, refs[kind], OWNER_TURN_READER),
    shared: one(memoryLookup, refs[kind], SHARED),
    receipt: one(receiptBookkeepingVerdicts, refs[kind], OWNER),
  }]));
}
const all = (state: string) => ({ owner: state, ownerTurn: state, shared: state, receipt: state });

it("a memory on an unplaced line nobody revoked reads shown for the owner, a shared reader and receipt bookkeeping", () => {
  const kept = capture("PARITY_KEPT_WORDS: the plant is watered on Tuesdays.");
  expect(database().prepare("SELECT count(*) AS n FROM memory_line_lineage").get()?.n).toBe(0); // the line is unplaced
  expect(reads(kept)).toEqual({ source: all("shown"), record: all("shown") });
});

it("the owner forgets an unplaced line: the owner's own read of its memory is unchanged (withheld) and the shared and receipt readers withhold too", () => {
  const gone = capture("PARITY_GONE_WORDS: the side gate code is 4417.");
  expect(database().prepare("SELECT count(*) AS n FROM memory_line_lineage").get()?.n).toBe(0);
  forget(gone.messageId);
  expect(reads(gone)).toEqual({ source: all("withheld"), record: all("withheld") });
});

it("the owner forgets another unplaced line of the thread: the owner's own read of a memory on a sibling unplaced line is what 72ea294e1b gave, and the shared and receipt readers withhold (fail closed)", () => {
  const sibling = capture("PARITY_SIBLING_WORDS: the bike lock is on the porch."), gone = capture("PARITY_OTHER_WORDS: the alarm is set at night.");
  expect(database().prepare("SELECT count(*) AS n FROM memory_line_lineage").get()?.n).toBe(0);
  forget(gone.messageId);
  expect(reads(gone)).toEqual({ source: all("withheld"), record: all("withheld") });
  expect(reads(sibling)).toEqual({ source: all("withheld"), record: all("withheld") });
});
