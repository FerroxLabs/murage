// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-s-memrows (MAIN SIMPLIFY lane; DEEPDIVE-memory row 5; row 2's witness is in worker-priority.test.ts).
// Owners: these witnesses and the fix = q1024-s-memrows; search hydration and index gating = the q1024-memrecall lanes;
// the gate rig = q1024-memgate; rulings = MAIN.
// Entered through the routes the server calls: memoryOwnerRoute("/api/memory/action") for the owner's own pause and resume,
// and memoryAgentRoute("/api/internal/memory/search") for the bot's memory_search, over the helper's own query function
// (worker-query.ts answerQuery) on a real index and a real issued MemoryAccess. Nothing under test is stubbed.
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ownerMemoryTicket } from "./authority.ts";
import * as messages from "../message-db.ts";
import type { Message } from "../store.ts";
import { captureWork } from "./chunks.ts";
import { MemoryEligibility } from "./eligibility.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { recordLearningEvent } from "./learning-ledger.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { memoryState, setMemoryMode } from "./repository.ts";
import { memoryAgentRoute } from "./routes.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { answerQuery } from "./worker-query.ts";
import type { MemorySearchInput } from "./worker-protocol.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
let index: MemoryIndex | undefined;

beforeEach(() => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
});
afterEach(() => { index?.close(); index = undefined; closeMemoryIndexReader(); });

function accessOf(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
/** The helper's real answer (answerQuery: eligibility, scan, lists) over a real index, as the worker gives it. */
function helper(): MemorySearchBridge {
  return { search: async (input: MemorySearchInput) => {
    const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
    try { return answerQuery(index!, eligibility, input, null, "model").result; } finally { eligibility.close(); }
  } };
}
const entry = (id: string, version: number, text: string): IndexedMemory => ({ id, version, scopeId: ensureScope("bot", "a"), text, deleted: false });
/** An active owner statement, in the store and in the word index (the state an indexed save is in). */
async function saved(id: string, text: string) {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, ensureScope("bot", "a"), text);
  db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
  if (!index) { for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true }); index = await openTestIndex(INDEX_PATH()); index.prepareModel("model"); }
  await put(index, [entry(id, 1, text)]);
}
const search = async (query: string, ownerTurn: boolean) =>
  (await memoryAgentRoute("/api/internal/memory/search", { query }, accessOf(), helper(), undefined, null, { ownerTurn }) as { hits: Array<{ id: string; version: number; text: string }> }).hits;
const act = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", body, ownerMemoryTicket(), ROSTER);
const revisions = () => database().prepare("SELECT policy_revision AS policy,data_revision AS data FROM memory_meta").get() as { policy: number; data: number };

// DEEPDIVE-memory row 5 (settings.ts configure: every change, a pause and its resume included, moved both revisions and ended every disclosure).
it("W-PAUSE pause then resume writes the mode only: both revisions stay, and a search after resume answers as before", async () => {
  await saved("kettle", "Kettle preference: the copper kettle on the left shelf.");
  const before = revisions();
  await act({ action: "configure", mode: "paused" });
  expect(memoryState().mode).toBe("paused");
  await expect(search("kettle preference", false)).rejects.toThrow("MEMORY_NOT_ACTIVE");
  await act({ action: "configure", mode: "active" });
  expect(memoryState().mode).toBe("active");
  expect(revisions()).toEqual(before);
  expect((await search("kettle preference", false)).map(hit => hit.id)).toEqual(["kettle"]);
});
it("W-PAUSE-NARROW control: switching memory off, or excluding a chat, still moves both revisions", async () => {
  const before = revisions();
  await act({ action: "configure", mode: "active", excludedThreadIds: ["thread-a"] });
  const excluded = revisions();
  expect([excluded.policy, excluded.data]).toEqual([before.policy + 1, before.data + 1]);
  await act({ action: "configure", mode: "off" });
  expect([revisions().policy, revisions().data]).toEqual([excluded.policy + 1, excluded.data + 1]);
});

// SIMPLIFY-AUDIT row 2 (search.ts: the relevance rules applied after the ranking). A ticket id is an "exact reference" to relevance.ts:
// the memory does not repeat it, so the rule dropped the hit the word index had ranked. q1026-l4delrecall (MAIN-RULING :18122 option (a),
// TRIAGE-1026 2c "no relevance filter above it"): relevance.ts is deleted, so every reader reads the ranking as the owner's turn does.
const QUESTION = "What is my kettle preference for ticket KT-88?";
it("W-RANK-OWNER the owner's own typed turn gets the ranked hit even when the question names a ticket id the memory does not repeat", async () => {
  await saved("kettle", "Kettle preference: the copper kettle on the left shelf.");
  expect((await search(QUESTION, true)).map(hit => hit.id)).toEqual(["kettle"]);
});
it("W-RANK-OTHERS a turn that is not the owner's own typed turn gets the same ranked hit (no evidence rules above the ranking)", async () => {
  await saved("kettle", "Kettle preference: the copper kettle on the left shelf.");
  expect((await search("What is my kettle preference?", false)).map(hit => hit.id)).toEqual(["kettle"]);
  expect((await search(QUESTION, false)).map(hit => hit.id)).toEqual(["kettle"]);
});

// FABLE review of 418a5f0261, H2: the pause used to move policy_revision, and that was what stopped a capture already claimed from
// writing after the owner pressed Pause. The pause writes the mode only now, so the place that commits reads the mode itself
// (jobs.ts publishMemoryWork, the function the worker controller calls with the helper's result).
const jobStatus = (id: string) => String((database().prepare("SELECT status FROM memory_jobs WHERE id=?").get(id) as { status: string }).status);
function publish(work: NonNullable<ReturnType<typeof claimMemoryJob>>): string {
  try { publishMemoryWork(work, "fixture", captureWork(work)); return "written"; } catch (error) { return (error as Error).message; }
}
it("W-PAUSE-WRITE a capture claimed while memory was on writes nothing once the owner has paused; after the resume it is claimed again and written", async () => {
  messages.appendMessage("thread-a", { id: "u1", role: "user", kind: "text", text: "The spare key is with the neighbour at number nine.", parentId: null, at: 1, origin: "desktop" } as Message);
  const work = claimMemoryJob("fixture");
  expect(work, "setup: the capture job is claimed while memory is on").not.toBeNull();
  await act({ action: "configure", mode: "paused" });
  expect(memoryState().mode, "setup: memory is paused").toBe("paused");
  expect(publish(work!), "the claimed capture is refused where it commits").toBe("STALE_MEMORY_SOURCE");
  expect(jobStatus(work!.id), "the refused job is not marked done").toBe("leased");
  expect(claimMemoryJob("fixture", Date.now() + 120_000), "nothing is claimed while paused").toBeNull();
  await act({ action: "configure", mode: "active" });
  const again = claimMemoryJob("fixture", Date.now() + 120_000);
  expect(again?.id, "after the resume the same job is claimed again").toBe(work!.id);
  expect(publish(again!), "and it is written").toBe("written");
});
it("W-PAUSE-WRITE-ON control: with no pause the claimed capture is written", async () => {
  messages.appendMessage("thread-a", { id: "u1", role: "user", kind: "text", text: "The spare key is with the neighbour at number nine.", parentId: null, at: 1, origin: "desktop" } as Message);
  const work = claimMemoryJob("fixture");
  expect(work, "setup: the capture job is claimed while memory is on").not.toBeNull();
  expect(publish(work!), "the claimed capture is written").toBe("written");
});

// ASTRA :10170: the two witnesses above call publishMemoryWork themselves, so they skip what the worker controller does with a refused publication.
// This one delivers the helper's result to the controller the way the worker's message does (onWorkerMessage "result"), so the controller's own
// handling stands under test: the refused result is discarded, the job is requeued without an attempt spent, and the next claim writes it.
it("W-PAUSE-CONTROLLER a result the worker delivers while the owner has paused is discarded and the job requeued, with no attempt spent; after the resume it is claimed and written", async () => {
  messages.appendMessage("thread-a", { id: "u1", role: "user", kind: "text", text: "The spare key is with the neighbour at number nine.", parentId: null, at: 1, origin: "desktop" } as Message);
  const controller = new MemoryWorkerController();
  const held = controller as unknown as { owner: string; child: unknown; ready: boolean; work: ReturnType<typeof claimMemoryJob>; scheduleTick(started: number): void; later(step: () => void, delay?: number): void; onWorkerMessage(child: unknown, event: unknown): void };
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    // the controller publishes in a step it schedules after the handler returns; the test runs that step itself
    const pending: Array<() => void> = [];
    held.scheduleTick = () => {}; held.later = step => { pending.push(step); };
    const deliver = (work: NonNullable<ReturnType<typeof claimMemoryJob>>) => { held.onWorkerMessage(held.child, { type: "result", result: captureWork(work) }); expect(pending, "the controller scheduled its publication").toHaveLength(1); pending.shift()!(); };
    const work = claimMemoryJob(held.owner);
    expect(work, "setup: the capture job is claimed while memory is on").not.toBeNull();
    const row = (id: string) => database().prepare("SELECT status,attempts FROM memory_jobs WHERE id=?").get(id) as { status: string; attempts: number };
    const records = () => (database().prepare("SELECT count(*) AS n FROM memory_records").get() as { n: number }).n;
    const attempts = row(work!.id).attempts, recordsBefore = records();
    held.child = { kill() {}, on() {}, send() {} }; held.ready = true; held.work = work;
    await act({ action: "configure", mode: "paused" });
    expect(memoryState().mode, "setup: memory is paused").toBe("paused");
    deliver(work!);
    expect(held.work, "the controller let go of the refused work").toBeNull();
    expect(records(), "nothing was written under the pause").toBe(recordsBefore);
    expect(row(work!.id), "the job is requeued, not done and not failed, and no attempt is spent").toEqual({ status: "pending", attempts });
    await act({ action: "configure", mode: "active" });
    const again = claimMemoryJob(held.owner, Date.now() + 120_000);
    expect(again?.id, "after the resume the same job is claimed again").toBe(work!.id);
    held.work = again; deliver(again!);
    expect(row(work!.id).status, "and the controller's publication writes it").toBe("complete");
    expect(records(), "its records are written").toBeGreaterThan(recordsBefore);
  } finally { quiet.mockRestore(); await controller.stop(); }
});

// MAIN-RULING 2026-11-28T17:46:44Z (s-memrows row 1, option Z): the owner's own saves the word index has not taken yet are answered in
// addition to the ranked list, newest first, at most five, never in the place of a word hit (search.ts, recent.ts pendingOwnerSaves).
// The booted-server witness of the gate's own row (a save, then a natural question in a new thread) is server/memrows-fresh-save-1024-api.test.ts;
// these rows pin the rule's edges through the bot's search route on a real index.
const ASKED = "Which marker did I say stands for the late shipment?";
/** A record whose receipt is still pending: saved, not yet in the word index. */
function pending(id: string, text: string, at: number, kind = "fact") {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,?,?,'owner-statement','active',0,0,NULL,NULL,?)").run(id, ensureScope("bot", "a"), kind, text, at);
  db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)").run(id);
}
async function shipmentNotes() {
  for (let n = 1; n <= 12; n++) await saved(`note-${String(n).padStart(2, "0")}`, `Late shipment marker note ${n}: which marker stands for the late shipment was asked on day ${n}.`);
}
const ids = (hits: Array<{ id: string }>) => hits.map(hit => hit.id);
it("W-Z-FIVE the five newest pending owner saves follow the full ranked list; an older save, what learning made current on its own and a capture window do not", async () => {
  await shipmentNotes();
  for (let n = 1; n <= 7; n++) pending(`save-${n}`, n === 7 ? "The gate fixture marker marlin8830 means the late shipment." : `Zebra crossing reminder number ${n}.`, 100 + n);
  pending("candidate:auto1", "Extracted on its own: the owner mentioned a late shipment.", 200);
  // made current by automatic learning: the ledger line activateGroundedMemory writes for it (automatic-learning.ts)
  recordLearningEvent(database(), { kind: "activated", scopeId: ensureScope("bot", "a"), recordId: "candidate:auto1", recordVersion: 1 });
  pending("window-1", "A capture window of the chat about the late shipment marker.", 201, "source");
  // a bot's own save that the learning policy made current (no extraction id): it carries the same ledger line
  pending("botsave-auto", "Saved by the bot outside the owner's turn: a late shipment was mentioned.", 202);
  recordLearningEvent(database(), { kind: "activated", scopeId: ensureScope("bot", "a"), recordId: "botsave-auto", recordVersion: 1 });
  // another bot's pending saves, newer than every one above and more than the walk hands back: they are not this reader's
  const other = ensureScope("bot", "b");
  for (let n = 1; n <= 40; n++) {
    database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,?)").run(`other-${n}`, other, `Another bot's note ${n}.`, 300 + n);
    database().prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)").run(`other-${n}`);
  }
  const answer = await memoryAgentRoute("/api/internal/memory/search", { query: ASKED }, accessOf(), helper(), undefined, null, { ownerTurn: true }) as { hits: Array<{ id: string }>; partial?: boolean; missed?: boolean; coverageComplete?: boolean };
  const hits = ids(answer.hits);
  expect({ partial: answer.partial === true, missed: answer.missed === true, incomplete: answer.coverageComplete === false }, "the answer with the saves added is a full one").toEqual({ partial: false, missed: false, incomplete: false });
  expect(hits.slice(0, 10).every(id => id.startsWith("note-")), `the ten ranked places stay with the word index's own hits: ${hits.join(" ")}`).toBe(true);
  expect(hits.slice(10), `after the ranked list: the five newest owner saves, newest first, and nothing else: ${hits.join(" ")}`).toEqual(["save-7", "save-6", "save-5", "save-4", "save-3"]);
});
it("W-Z-FORGET a pending owner save the owner forgot is not answered", async () => {
  await shipmentNotes();
  pending("save-1", "The gate fixture marker marlin8830 means the late shipment.", 101);
  expect(ids(await search(ASKED, true)).slice(10), "before the forget the pending save is answered after the ranked list").toEqual(["save-1"]);
  await act({ action: "forget", kind: "record", id: "save-1" });
  expect(ids(await search(ASKED, true)).includes("save-1"), "the forgotten save is gone from the answer").toBe(false);
});
it("W-Z-OWNER-TURN control: a search that is not made in the owner's own typed turn gets the ranked list alone", async () => {
  await shipmentNotes();
  pending("save-1", "The gate fixture marker marlin8830 means the late shipment.", 101);
  expect(ids(await search(ASKED, true)).includes("save-1"), "the owner's own turn is answered the pending save").toBe(true);
  expect(ids(await search(ASKED, false)).includes("save-1"), "another turn is not").toBe(false);
});
it("W-Z-EDIT an owner edit of an extracted fact that learning had made current, still pending, counts as the owner's save", async () => {
  await shipmentNotes();
  const db = database(), scope = ensureScope("bot", "a");
  recordLearningEvent(db, { kind: "activated", scopeId: scope, recordId: "candidate:x1", recordVersion: 1 });
  db.prepare("INSERT INTO memory_records VALUES('candidate:x1',1,?,'fact','Extracted: the marker is marlin0000.','assistant-inference','superseded',0,0,NULL,NULL,50)").run(scope);
  db.prepare("INSERT INTO memory_records VALUES('candidate:x1',2,?,'fact','The gate fixture marker marlin8830 means the late shipment.','owner-statement','active',0,0,NULL,'candidate:x1',60)").run(scope);
  db.prepare("INSERT INTO memory_projection_receipts VALUES('candidate:x1',2,0,'pending','pending',NULL)").run();
  const hits = await search(ASKED, true);
  expect(hits.slice(10).map(hit => `${hit.id}:${hit.version}`), "the edited version follows the ranked list").toEqual(["candidate:x1:2"]);
});
it("W-Z-KEEP an extracted fact the owner kept from its card, still pending, counts as the owner's save", async () => {
  await shipmentNotes();
  database().prepare("INSERT INTO memory_records VALUES('candidate:k1',1,?,'fact','The gate fixture marker marlin8830 means the late shipment.','owner-statement','candidate',0,0,NULL,NULL,70)").run(ensureScope("bot", "a"));
  await act({ action: "review-keep", actionId: "keep-fixture-0001", id: "candidate:k1", version: 1 });
  expect(database().prepare("SELECT r.state,p.lexical_status AS receipt FROM memory_records r JOIN memory_projection_receipts p ON p.record_id=r.id AND p.record_version=r.version WHERE r.id='candidate:k1'").get(), "setup: the Keep made it current and its receipt is pending").toEqual({ state: "active", receipt: "pending" });
  expect(ids(await search(ASKED, true)).slice(10), "the kept fact follows the ranked list").toEqual(["candidate:k1"]);
});
it("W-Z-APPROVE an extracted fact the owner approved on the Memory screen, still pending, counts as the owner's save", async () => {
  await shipmentNotes();
  database().prepare("INSERT INTO memory_records VALUES('candidate:a1',1,?,'fact','The gate fixture marker marlin8830 means the late shipment.','owner-statement','candidate',0,0,NULL,NULL,80)").run(ensureScope("bot", "a"));
  await act({ action: "approve", id: "candidate:a1", version: 1 });
  expect(database().prepare("SELECT r.state,p.lexical_status AS receipt FROM memory_records r JOIN memory_projection_receipts p ON p.record_id=r.id AND p.record_version=r.version WHERE r.id='candidate:a1'").get(), "setup: the approval made it current and its receipt is pending").toEqual({ state: "active", receipt: "pending" });
  expect(ids(await search(ASKED, true)).slice(10), "the approved fact follows the ranked list").toEqual(["candidate:a1"]);
});
