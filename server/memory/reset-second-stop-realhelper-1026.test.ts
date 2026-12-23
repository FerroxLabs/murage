// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-gapquitfix (ASTRA :32963 on 90c5a091db, MAIN-RULING :32995, MAIN-ASK :33175; owners: fix + witness = q1026-gapquitfix,
// reset-lifecycle sign-off = MAIN, integration = q1026-projmerge). A live helper whose index stops must get its reset, and a SECOND
// distinct stop on the same live helper, after the first reset finished, must get its own reset too; until then a Settings Forget
// cannot leave the index. Real controller, real spawned helper, real WAL stop (stopInPlace writes the durable -walstop marker), real
// index-stop message, real reset-exit, real rebuild. The only fixture is the moment of each stop (once per word, across helpers): S1
// stops the live writer in place inside a batch; S2 loads an old-style segment pile, so the real batch is answered (segment-gate) and
// the real maintenance then stops at the segment limit on the same live helper with no batch out (90c5a091db's legacy pile). The
// test ages the waiting row's due time (the backoff wait is hours; Date is not faked, so no other deadline jumps).
import type { ChildProcess, ForkOptions } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { setMemoryMode } from "./repository.ts";
import { INDEX_OVERRUN_TABLE } from "./schema.ts";
import { FTS_SEGMENT_LIMIT } from "./segment-limit.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { completeIndexReset, indexResetDue, indexResetPending, indexResetWaitMs, MemoryWorkerController } from "./worker-controller.ts";

type Msg = { type: string; [key: string]: unknown };
const fixture = vi.hoisted(() => ({ seen: [] as Array<{ pid: number; m: Msg }>, sent: [] as Array<{ pid: number; m: Msg }>, preload: null as string | null, stderr: "" }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    const child = actual.fork(file, args, fixture.preload ? { ...options, execArgv: [...options.execArgv!, "--import", fixture.preload] } : options);
    child.stderr!.on("data", data => { fixture.stderr = (fixture.stderr + data).slice(-3000); });
    child.on("message", (m: Msg) => { fixture.seen.push({ pid: child.pid!, m: { ...m } }); });
    child.send = new Proxy(child.send, { apply(send, receiver, args) {
      fixture.sent.push({ pid: child.pid!, m: args[0] as Msg });
      return Reflect.apply(send, receiver, args);
    } });
    return child;
  } };
});

const STOP_ONE = "first stop fixture words";
const STOP_TWO = "second stop fixture words";
const FORGOTTEN = "amber harbor fixture";
const KEPT = "cedar compass fixture";
const indexPath = () => join(DATA_DIR, "memory-index.db");

// The preload fires each stop word once (the fired list is a file: the rebuild after a reset replays the same record and must not stop
// again). STOP_ONE stops the live writer in place (the production stop path) before its batch. STOP_TWO loads an old-style segment pile
// into the real file and refuses the first two merge admissions, so the batch is answered segment-gate and maintenance stops at the
// real segment limit (controller-charge-real-worker at 90c5a091db): a stop on a live helper with no batch outstanding.
function installStopPreload() {
  const script = join(DATA_DIR, "stop-preload.mjs");
  const fired = join(DATA_DIR, "stop-fired.txt");
  writeFileSync(fired, "");
  writeFileSync(script, `
    import { readFileSync, appendFileSync } from "node:fs";
    import { MemoryIndex } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const apply = MemoryIndex.prototype.applyBatch;
    const fire = (records, word) => records.some(r => r.text === word) && !readFileSync(${JSON.stringify(fired)}, "utf8").split("\\n").includes(word);
    MemoryIndex.prototype.applyBatch = function (records) {
      if (fire(records, ${JSON.stringify(STOP_ONE)}) && !this.writer.stopped) {
        appendFileSync(${JSON.stringify(fired)}, ${JSON.stringify(STOP_ONE)} + "\\n");
        try { this.writer.stopInPlace("log_over_c", { type: "live", kind: "group", reserve: 0, seq: this.writer.seq }); }
        catch (error) { if (!this.writer.stopped) throw error; }
      }
      if (fire(records, ${JSON.stringify(STOP_TWO)})) {
        appendFileSync(${JSON.stringify(fired)}, ${JSON.stringify(STOP_TWO)} + "\\n");
        const db = this.db;
        db.exec("INSERT INTO lexical(lexical,rank) VALUES('automerge',0),('crisismerge',100000)");
        const insert = db.prepare("INSERT INTO lexical(id,version,text) VALUES(?,1,'fixture filler')");
        for (let i = 0; i < ${FTS_SEGMENT_LIMIT - 96}; i++) insert.run("legacy-" + i);
        const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (checkpoint.busy !== 0) throw new Error("fixture: legacy segments were not checkpointed");
        if (this.segmentCount("lexical") < ${FTS_SEGMENT_LIMIT - 96}) throw new Error("fixture: missing legacy segments");
        const admit = this.writer.admit.bind(this.writer);
        let refused = 0;
        this.writer.admit = (kind, reserve) => kind === "merge" && refused++ < 2 ? false : admit(kind, reserve);
      }
      return apply.call(this, records);
    };
  `);
  fixture.preload = pathToFileURL(script).href;
}

let controller: MemoryWorkerController;
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  setMemoryMode("active");
  Object.assign(fixture, { seen: [], sent: [], preload: null, stderr: "" });
  controller = new MemoryWorkerController({ startHoldMs: 0 });
});
afterEach(async () => { await controller.stop(); closeDatabase(); });

type Row = { resets: number; reset_id: number; state: string; due_at: number; kind: string; stop_file_id: string | null; stop_seq: number | null; last_stop_at: number | null };
const row = () => (database().prepare(`SELECT resets,reset_id,state,due_at,kind,stop_file_id,stop_seq,last_stop_at FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get() as Row | undefined) ?? null;
const ownerAction = (ticket: object, body: unknown) => memoryOwnerRoute("/api/memory/action", body, ticket, { bots: [], groups: [] });
const status = (id: string) => database().prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id=?").get(id)?.lexical_status;
const transcript = () => JSON.stringify(fixture.seen.slice(-15).map(({ pid, m }) => [pid, m.type, m.failed])) + fixture.stderr;
const stops = () => fixture.seen.filter(({ m }) => m.type === "index-stop");
const sentTo = (pid: number, type: string) => fixture.sent.filter(s => s.pid === pid && s.m.type === type);
const initsWithReset = () => fixture.sent.filter(s => s.m.type === "init" && s.m.reset);
const initialisedOf = (pid: number) => fixture.seen.find(s => s.pid === pid && s.m.type === "initialised")?.m;
function indexContains(text: string) {
  return ["", "-wal", "-shm"].some(suffix => {
    try { return readFileSync(indexPath() + suffix).includes(text); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  });
}
async function remember(ticket: object, actionId: string, text: string) {
  const saved = await ownerAction(ticket, { action: "remember", actionId, text });
  if (!("record" in saved) || !saved.record) throw new Error("fixture: missing saved record");
  return saved.record;
}

it("a live helper's second stop after a finished reset gets its own reset, and a Settings Forget then leaves the index", async () => {
  installStopPreload();
  const ticket = ownerMemoryTicket();
  controller.start();
  controller.warmForIntent();
  const forgotten = await remember(ticket, "forgotten-record", FORGOTTEN);
  const kept = await remember(ticket, "kept-record", KEPT);
  await vi.waitFor(() => expect([status(forgotten.id), status(kept.id)], transcript()).toEqual(["indexed", "indexed"]), { timeout: 20_000 });

  // S1: the live helper's writer stops; its index-stop must reach the durable row, and the reset falls due at once (no history).
  await remember(ticket, "stop-one-record", STOP_ONE);
  await vi.waitFor(() => expect(stops().length, transcript()).toBeGreaterThan(0), { timeout: 20_000 });
  const first = stops()[0]!;
  const s1 = (first.m.stop ?? first.m) as { fileId: string; seq: number };
  await vi.waitFor(() => expect(row(), "the live helper's first stop is recorded").toMatchObject({ stop_file_id: s1.fileId, stop_seq: s1.seq }), { timeout: 10_000 });

  // R1: the stopped helper is sent reset-exit, the next one carries R1 and finishes it.
  await vi.waitFor(() => expect(sentTo(first.pid, "reset-exit").length, transcript()).toBe(1), { timeout: 15_000 });
  await vi.waitFor(() => expect(initsWithReset().length, transcript()).toBe(1), { timeout: 20_000 });
  const r1 = (initsWithReset()[0]!.m.reset as { resetId: number }).resetId;
  const helper2 = initsWithReset()[0]!.pid;
  await vi.waitFor(() => expect(row(), transcript()).toMatchObject({ reset_id: r1, state: "complete" }), { timeout: 20_000 });
  expect(initialisedOf(helper2)).toMatchObject({ resetDone: r1 });
  // control: a duplicate R1 completion writes nothing
  const afterR1 = row();
  expect(completeIndexReset(r1)).toBe("none");
  expect(row()).toEqual(afterR1);

  // S2: the SAME live helper (it carried R1) stops again, on the rebuilt file: a distinct stop, reported after its batch was answered
  // (segment-gate), so no batch is outstanding when R2 falls due.
  await remember(ticket, "stop-two-record", STOP_TWO);
  await vi.waitFor(() => expect(stops().filter(s => s.pid === helper2).length, transcript()).toBeGreaterThan(0), { timeout: 30_000 });
  const second = stops().find(s => s.pid === helper2)!;
  const s2 = (second.m.stop ?? second.m) as { fileId: string; seq: number; kind: string; reason?: string };
  expect(s2).toMatchObject({ kind: "merge", reason: "segment_limit:lexical" });
  const answered = fixture.seen.findIndex(s => s.pid === helper2 && s.m.type === "index-result" && s.m.failed === "segment-gate");
  expect(answered, "the S2 batch was answered before the stop").toBeGreaterThan(-1);
  expect(fixture.seen.indexOf(second)).toBeGreaterThan(answered);
  expect(`${s2.fileId}:${s2.seq}`).not.toBe(`${s1.fileId}:${s1.seq}`);
  await vi.waitFor(() => expect(row(), "the live helper's second stop is recorded").toMatchObject({ stop_file_id: s2.fileId, stop_seq: s2.seq, state: "waiting" }), { timeout: 10_000 });
  const waiting = row()!;
  const r2 = waiting.reset_id;
  expect(r2).not.toBe(r1);
  // backoff kept: the repeat within the window waits indexResetWaitMs(k) > 0 from its stop
  expect(waiting.resets).toBe(afterR1!.resets + 1);
  expect(waiting.due_at - waiting.last_stop_at!).toBe(indexResetWaitMs(waiting.resets));
  expect(indexResetWaitMs(waiting.resets)).toBeGreaterThan(0);
  // control: a stale R1 completion never closes R2
  expect(completeIndexReset(r1)).toBe("none");
  expect(row()).toEqual(waiting);

  // Settings Forget while R2 waits: accepted, its index cleanup pending, and no reset-exit before R2 is due.
  expect(await ownerAction(ticket, { action: "forget", kind: "record", id: forgotten.id })).toMatchObject({ status: "excluded", derivedCleanup: "pending" });
  controller.wake();
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(sentTo(helper2, "reset-exit"), "no reset before its backoff ends").toEqual([]);
  expect(indexResetDue()).toBeNull();
  expect(indexResetPending()).toBe(true);

  // The backoff ends (the row's due time is aged; Date is not faked).
  database().prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET due_at=? WHERE id=1`).run(Date.now() - 1);
  // Assert 1: R2 is due on the durable row.
  expect(indexResetDue(), "R2 falls due").toMatchObject({ resetId: r2 });
  controller.wake();
  // Assert 2: the live helper that carried R1 is sent reset-exit for R2, and R2 completes.
  await vi.waitFor(() => expect(sentTo(helper2, "reset-exit").length, "the live helper is reset for R2").toBe(1), { timeout: 15_000 });
  await vi.waitFor(() => expect(initsWithReset().map(s => (s.m.reset as { resetId: number }).resetId), transcript()).toEqual([r1, r2]), { timeout: 20_000 });
  await vi.waitFor(() => expect(row(), transcript()).toMatchObject({ reset_id: r2, state: "complete" }), { timeout: 20_000 });
  expect(indexResetPending()).toBe(false);

  // This Forget settles physically: its words leave the index files, the kept record is indexed again.
  await vi.waitFor(() => {
    expect({ receipt: status(forgotten.id), containsWords: indexContains(FORGOTTEN), kept: status(kept.id) }, "Forget settles once R2 is done")
      .toEqual({ receipt: "deleted", containsWords: false, kept: "indexed" });
  }, { timeout: 20_000 });
  // And nothing more: no third reset start, no second reset-exit to the helper that carried R1.
  controller.wake();
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect({ resets: initsWithReset().map(s => (s.m.reset as { resetId: number }).resetId), exits: sentTo(helper2, "reset-exit").length }, "no reset after R2")
    .toEqual({ resets: [r1, r2], exits: 1 });
}, 120_000);
