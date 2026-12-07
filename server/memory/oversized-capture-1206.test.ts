// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: lane q1025-warmkeep owns this witness and the rule it pins (an owed owner capture is never refused by the grant for its size,
// MAIN-RULING :17062 (2), removal shape); io-budget.ts owns the per-transaction grant (beforeWrite, finishGrant, settle); worker-controller.ts
// owns the deferred publication (deliver); jobs.ts owns publishMemoryWork and the claim's resume at a cursor (payloadSlice).
//
// W-OVERSIZED-WAL: the meter charges every WAL frame at least one OS page of header plus its page span, so on a host with 16 KiB pages one
// 2 KiB chunk can meter past the 1 MiB cap of a grant (Cloud Astra warmkeep3: 40 frames, 1,440 KiB). The native grant refused the
// publication (finishGrant), deliver re-armed it whole with the lease held, and every minute's grant refused it again: the capture never
// finished and no later message was claimed. No split size fits such a chunk. Modelled here on a 4 KiB host by giving a capture write
// 1/SCALE of its room (ioBudget.backgroundRoom), so beforeWrite admits a real ticket and begins a real native grant smaller than one
// publication's WAL (16 KiB-page frames against the 1 MiB cap); the claims still fit their grant; the refusal itself is the real native meter's and the
// real finishGrant's. Base 667b31e785: the owner capture stays leased (RED).
//
// W1 (MAIN-RULING :17081, arbiter fd-warmkeep4 8): a 64 KiB owner message (32 chunks, one transaction) at the same modelled pages is ONE
// publication, no refusal, the next message claimed, every chunk byte-equal to its source, the uncapped tickets exactly the publications
// (claims keep their cap) and the ledger's background bytes grown by exactly what each metered. W4: a grant that expires mid-publication
// (a starting turn) is still refused, the lease is kept, and the retry completes it.
//
// W-FEFF: a 64 KiB claim slice of an owner message whose next byte is U+FEFF resumes the job at that cursor; the claim decoded the slice with
// a BOM-stripping TextDecoder, so the mark was dropped and every chunk after it covered different source bytes than its text. Base: RED.
import { AsyncResource } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureWork } from "./chunks.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { ioMeterWallTime } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetMemoryClaimCursor } from "./jobs.ts";
import { resetParkSweep } from "./park.ts";
import { setMemoryMode } from "./repository.ts";
import { settleFixtureIndexGrant } from "./testing/helper-permits.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import type { MemoryWork } from "./worker-protocol.ts";

// the host model: a capture write's room divided by `scale` (1 = this host); every capture ticket settled (bytes it wrote) and every refusal
const grant = vi.hoisted(() => ({ scale: 1, settled: [] as Array<{ ticket: number; used: number; uncapped: boolean; charged: number }>, refused: 0, other: 0, expire: 0, expired: 0, answered: false }));

type Internals = { child: unknown; ready: boolean; work: MemoryWork | null; onWorkerMessage(child: unknown, message: unknown): void };
let controller: MemoryWorkerController, internals: Internals;
// 16 KiB OS pages charge each 4 KiB frame's header and page span 4 times over: room / 4 is the same grant against a 4 KiB-page meter.
// Measured on this fixture at scale 1: a capture claim settles ~61 KiB, the one-chunk publication ~405-480 KiB, the cap at scale 4 is ~341 KiB.
const SCALE = 4;
// v6b (b34race B1: the meter charges each OS page of a grant once): the one-chunk publication now meters ~160 KiB (40 frames of
// 4 KiB + 24) and the cap at SCALE is ~257 KiB, so it fit its grant and no write went past its ticket. W-OVERSIZED-WAL keeps the field
// case of B1 (a 160 KiB publication in a late minute's small room) with a room of 1/WAL_SCALE: cap ~103 KiB, the ~48 KiB claim still fits.
const WAL_SCALE = 10;

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetParkSweep(); resetMemoryClaimCursor();
  resetWorkerLog(); grant.scale = 1; grant.settled = []; grant.refused = 0; grant.other = 0; grant.expire = 0; grant.expired = 0; grant.answered = false;
  const room = ioBudget.backgroundRoom.bind(ioBudget), settle = ioBudget.settle.bind(ioBudget), refusal = ioBudget.noteBgRefusal.bind(ioBudget);
  const capture = () => ioBudget.currentSource() === "memory-capture";
  vi.spyOn(ioBudget, "backgroundRoom").mockImplementation(() => { const r = room(); return capture() ? Math.floor(r / grant.scale) : r; });
  // what each capture ticket wrote, whether it was an uncapped publication, and what the ledger's background bytes grew by when it settled
  const uncapped = (ticket: object) => (ioBudget as unknown as { uncappedTickets?: WeakSet<object> }).uncappedTickets?.has(ticket) === true;
  vi.spyOn(ioBudget, "settle").mockImplementation((...args: Parameters<typeof ioBudget.settle>) => {
    if (!capture()) return settle(...args);
    const flag = uncapped(args[0]);
    const before = ioBudget.admissionState().bg;
    try { return settle(...args); } finally { const charged = ioBudget.admissionState().bg - before; grant.settled.push({ ticket: args[0].bytes, used: args[1], uncapped: flag, charged }); }
  });
  // W4: with `expire` set, the capture writes after the helper's answer (the publication; base has no marker to name it) begin with a slice deadline already past (a turn started), as withSyncSource sets it
  const deadline = ioBudget.currentSliceDeadline.bind(ioBudget);
  vi.spyOn(ioBudget, "currentSliceDeadline").mockImplementation(() => {
    // (every read of the deadline in that attempt: beforeWrite reads it twice; the attempt after its refusal gets the real deadline)
    if (publishing() && grant.answered && grant.expire > 0 && grant.refused === 0) { grant.expired = 1; return ioMeterWallTime() - 1_000; }
    return deadline();
  });
  // a refusal inside an owed publication (base: every capture write, it has no publication marker) vs any other capture write's (kept capped)
  const publishing = () => capture() && (ioBudget as unknown as { owedPublishing?: boolean }).owedPublishing !== false;
  vi.spyOn(ioBudget, "noteBgRefusal").mockImplementation(() => { if (publishing()) grant.refused++; else if (capture()) grant.other++; return refusal(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  // Node's timers run their callback in the async context that armed them; vitest's run it in the advancer's. Bind at arming time.
  for (const name of ["setTimeout", "setInterval", "setImmediate"] as const) {
    const fake = globalThis[name] as (run: (...args: unknown[]) => void, ...rest: unknown[]) => unknown;
    vi.spyOn(globalThis, name).mockImplementation(((run: (...args: unknown[]) => void, ...rest: unknown[]) => fake(AsyncResource.bind(run), ...rest)) as never);
  }
  // one second into a fresh minute (a different hour for every test: the ledger's minute never repeats)
  vi.setSystemTime(Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000 + 1_000);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  (ioBudget as unknown as { resetBgRelief?: () => void }).resetBgRelief?.();
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
  internals.child = { kill() {}, on() {}, send: (message: any) => {
    settleFixtureIndexGrant(message, event => internals.onWorkerMessage(internals.child, event));
    if (message.type === "index") setTimeout(() => internals.onWorkerMessage(internals.child, { type: "index-result", requestId: message.requestId, records: message.records.map((record: any) => ({ id: record.id, version: record.version, deleted: record.deleted })), embeddingStatus: "indexed" }), 10);
    // the helper's answer to a capture, a moment later, chunked as the helper chunks it
    if (message.stage === "capture") setTimeout(() => { grant.answered = true; internals.onWorkerMessage(internals.child, { type: "result", result: captureWork(message as MemoryWork) }); }, 10);
  } };
  internals.ready = true;
});
afterEach(async () => {
  ioBudget.setIsIdle(() => false);
  vi.restoreAllMocks(); vi.useRealTimers(); internals.child = null; internals.work = null;
  await controller.stop().catch(() => {});
  closeDatabase();
});

const jobs = () => database().prepare("SELECT s.speaker AS speaker,j.status AS status FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id ORDER BY j.rowid").all().map(row => `${String(row.speaker)}:${String(row.status)}`);
// the first (owner) source's evidence rows with their record text
const evidence = () => database().prepare("SELECT e.start_byte AS start,e.end_byte AS end,r.text AS text FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version WHERE r.kind='source' AND e.source_id=(SELECT id FROM memory_sources ORDER BY rowid LIMIT 1) ORDER BY e.start_byte").all() as Array<{ start: number; end: number; text: string }>;

it("W-OVERSIZED-WAL a 2 KiB owner capture whose WAL meters past its grant publishes in one run and the next message is claimed (base: refused whole every minute, leased forever)", async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  const text = "Durable evidence: the fixture shed is blue and the gate is green. ".repeat(31).slice(0, 2_000);
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text });
  grant.scale = WAL_SCALE;
  controller.start();
  await vi.advanceTimersByTimeAsync(2_000);
  appendMessage("thread", { id: "m1", at: 2, role: "bot", kind: "text", text: "Noted: the fixture shed is blue." });
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const over = grant.settled.filter(s => s.used > s.ticket);
  const seen = { jobs: jobs(), chunks: evidence().length, refused: grant.refused, other: grant.other, settled: grant.settled.length, over, maxTicket: Math.max(0, ...grant.settled.map(s => s.ticket)), leased: internals.work?.id ?? null };
  process.stderr.write(`[W-OVERSIZED-WAL] ${JSON.stringify(seen)}\n`);
  expect(seen.jobs, "the owner capture finished and the next message was claimed and published").toEqual(["owner:complete", "assistant:complete"]);
  expect(seen.refused, "no owed publication was refused by its grant: it ran once").toBe(0);
  // the scenario is real on this run: a capture transaction wrote more than the ticket (the native grant base gave it) and was settled whole
  expect(seen.over.length, "a capture transaction's WAL exceeded its ticket and settled every byte").toBeGreaterThan(0);
  expect(seen.chunks, "the 2 KiB owner message is one chunk").toBe(1);
  expect(evidence().map(row => row.text === Buffer.from(text).subarray(row.start, row.end).toString("utf8")), "the chunk is byte-equal to its source range").toEqual([true]);
  expect(seen.over.map(s => s.uncapped), "the transaction that wrote past its ticket was the uncapped publication").toEqual(seen.over.map(() => true));
}, 60_000);

const bigText = (n: number) => "Durable evidence: the fixture shed is blue and the gate is green. ".repeat(Math.ceil(n / 66) + 1).slice(0, n);

it("W1 a 64 KiB owner message at modelled 16 KiB pages is one publication of 32 chunks, unrefused, charged to the ledger whole, and the next message is claimed", async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  const text = bigText(65_536);
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text });
  grant.scale = SCALE;
  controller.start();
  await vi.advanceTimersByTimeAsync(2_000);
  appendMessage("thread", { id: "m1", at: 2, role: "bot", kind: "text", text: "Noted: the fixture shed is blue." });
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const bytes = Buffer.from(text), rows = evidence();
  const wrong = rows.filter(row => row.text !== bytes.subarray(row.start, row.end).toString("utf8")).map(row => `${row.start}-${row.end}`);
  const pubs = grant.settled.filter(s => s.uncapped);
  const seen = { jobs: jobs(), chunks: rows.length, wrong, refused: grant.refused, other: grant.other, pubs, capped: grant.settled.filter(s => !s.uncapped).length };
  process.stderr.write(`[W1] ${JSON.stringify(seen)}\n`);
  expect(seen.jobs, "the owner capture finished and the next message was claimed and published").toEqual(["owner:complete", "assistant:complete"]);
  expect(seen.refused, "no owed publication was refused by its grant").toBe(0);
  expect([seen.chunks, seen.wrong, rows.map(row => row.text).join("") === text], "32 chunks, each byte-equal to its source range, round-tripping the message").toEqual([32, [], true]);
  expect([pubs.length, pubs[0]?.used > pubs[0]?.ticket], "only the two publications (owner, then the next message) were uncapped, and the 64 KiB one wrote past its ticket").toEqual([2, true]);
  expect(pubs.map(p => p.charged), "the ledger's background bytes grew by exactly what each publication metered").toEqual(pubs.map(p => p.used));
}, 60_000);

// q1025-oversplit (MAIN-NOTE 2026-12-07T05:27:14Z): the exemption is every worker publication (deliver wraps each in withOwedPublish), not
// the owner's only: a 64 KiB bot message over its grant is also one publication, and the owner message behind it is claimed.
it("W1-BOT a 64 KiB bot message at modelled 16 KiB pages is one publication of 32 chunks, unrefused, and the owner message behind it is claimed", async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  const text = bigText(65_536);
  appendMessage("thread", { id: "m0", at: 1, role: "bot", kind: "text", text });
  grant.scale = SCALE;
  controller.start();
  await vi.advanceTimersByTimeAsync(2_000);
  appendMessage("thread", { id: "m1", at: 2, role: "user", kind: "text", text: "Is the fixture shed blue?" });
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const bytes = Buffer.from(text), rows = evidence();
  const wrong = rows.filter(row => row.text !== bytes.subarray(row.start, row.end).toString("utf8")).map(row => `${row.start}-${row.end}`);
  const pubs = grant.settled.filter(s => s.uncapped);
  const seen = { jobs: jobs(), chunks: rows.length, wrong, refused: grant.refused, other: grant.other, pubs };
  process.stderr.write(`[W1-BOT] ${JSON.stringify(seen)}\n`);
  expect(seen.jobs, "the bot capture finished and the owner message behind it was claimed and published").toEqual(["assistant:complete", "owner:complete"]);
  expect([seen.refused, seen.other], "no capture write was refused by its grant, the bot's publication included (unmarked, it would count in other)").toEqual([0, 0]);
  expect([seen.chunks, seen.wrong], "32 chunks, each byte-equal to its source range").toEqual([32, []]);
  expect([pubs.length, pubs[0]?.used > pubs[0]?.ticket], "two uncapped publications (the bot's 32 chunks in one, then the owner's), the first past its ticket (the case is real)").toEqual([2, true]);
}, 60_000);

// W4 is a guard, not a base defect: base's capped grant honours the expiry too (GREEN on base); the uncapped grant must keep it (mutant EXPIRY).
it("W4 a publication whose grant expires (a turn starts) is refused, keeps its lease, and completes on the retry (guard: base GREEN)", async () => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text: bigText(2_000) });
  grant.expire = 1;
  controller.start();
  let held: { expired: number; refused: number; leased: string | null; jobs: string[] } | null = null;
  for (let i = 0; i < 400 && !held; i++) {
    await vi.advanceTimersByTimeAsync(50);
    if (grant.expired === 1 && grant.refused > 0) held = { expired: grant.expired, refused: grant.refused, leased: internals.work?.id ?? null, jobs: jobs() };
  }
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const seen = { held, expired: grant.expired, refused: grant.refused, other: grant.other, after: jobs(), leased: internals.work?.id ?? null };
  process.stderr.write(`[W4] ${JSON.stringify(seen)}\n`);
  expect([seen.held?.refused ?? 0, seen.held?.jobs], "the expired publication was refused by its grant and the job stayed leased").toEqual([1, ["owner:leased"]]);
  expect(seen.held?.leased, "the worker kept the job during the retry").toBeTruthy();
  expect([seen.after, seen.leased], "the retry completed it and released the lease").toEqual([["owner:complete"], null]);
}, 60_000);

it.each([
  ["at byte 65536 (the second claim slice starts with it)", "a".repeat(65_536) + "\ufeff" + "tail after the mark, kept whole."],
  ["as the first character", "\ufeff" + "the message starts with the mark and keeps it."],
])("W-FEFF an owner message with U+FEFF %s is captured with every chunk equal to its source bytes (base: the mark is stripped, chunks shift)", async (_where, text) => {
  const stopped = stopWalMaintenance(); await vi.advanceTimersByTimeAsync(2_000); await stopped;
  appendMessage("thread", { id: "m0", at: 1, role: "user", kind: "text", text });
  controller.start();
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  const bytes = Buffer.from(text), rows = evidence();
  const wrong = rows.filter(row => row.text !== bytes.subarray(row.start, row.end).toString("utf8")).map(row => `${row.start}-${row.end}`);
  process.stderr.write(`[W-FEFF] ${JSON.stringify({ jobs: jobs(), rows: rows.length, wrong, last: rows.at(-1)?.end })}\n`);
  expect(jobs(), "the owner capture finished").toEqual(["owner:complete"]);
  expect(wrong, "every chunk's text is exactly the source bytes it names (the U+FEFF kept)").toEqual([]);
  expect(rows.map(row => row.text).join(""), "the chunks round-trip the message").toBe(text);
}, 60_000);
