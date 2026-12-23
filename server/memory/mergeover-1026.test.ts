// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-mergeover (1.0.26, ledger M24; MAIN-RULING 2026-12-16 on M24). Product owner of the rule: index-wal.ts commitCheck and
// the open rule, liveCheck, index-debt-ceiling.ts classifyIndexLog. Helper owner: worker.ts; ledger owner: worker-controller.ts.
// W-MERGEOVER-1026: one FTS5 merge step writes more log than its estimate (the merge reserve) once enough documents share one word
// (about 10.9 B of log per document). On the base the writer stops (rise_over_reserve), the index is set aside and rebuilt from
// messages.db, so the legacy entries are gone. With the fix the merge is logged and counted (MEMORY_INDEX_OVER_RESERVE) and goes on; the
// hard line (capLine, MEMW_C_BYTES) still stops. MAIN 2026-12-16 (choice b, general form): the same holds for every kind (the postings
// fill too, W-FILLOVER-1026): a rise over the reserve under the hard line is logged and counted (MEMORY_INDEX_OVER_RESERVE) and work goes on. Nothing in the helper or the index is stubbed: the controller forks the product helper
// (worker.ts), which runs its own fill loop and charges each checkpoint to the controller's real ledger. The fixture acts are the legacy
// file at the index path before the start and the io-budget clock (60 ledger seconds per real second; sizes and rules unchanged).
// LEXN=<n> sets the size (default 200,000; the 1M row runs with LEXN=1000000).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MEMW_SEGMENT_GATE, structureSegments } from "./memw-steps.ts";
import { indexStepFrames, IndexWalWriter, MEMW_C_BYTES, openIndexWal, type OpenedIndexWal, WalStop, walTestHooks, type WalKind } from "./index-wal.ts";
import { classifyIndexLog, INDEX_FRAME_BYTES } from "./index-debt-ceiling.ts";
import { helperStepBudget } from "./helper-admission.ts";
import { ioGrantSnapshot } from "../io-meter.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetProcessLeaseOwnersForTests } from "./jobs.ts";
import { closeSealed, openTestIndex, put, workerTick } from "./testing/open-index.ts";

const SIZE = Number(process.env.LEXN ?? 200_000);
const realRead = Reflect.get(ioBudget, "read") as () => unknown;
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead") as () => unknown;
const controllers: MemoryWorkerController[] = [];
beforeEach(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetProcessLeaseOwnersForTests();
  await stopWalMaintenance();
  setMemoryMode("capture");
  const t0 = performance.now(), read = () => ({ at: 10_000 + Math.round((performance.now() - t0) * 60), fsWriteBlocks: 0, cpuMicros: 0 });
  Reflect.set(ioBudget, "read", read); Reflect.set(ioBudget, "admissionRead", read); ioBudget.resetAdmissionForFixture(); ioBudget.setIsIdle(() => false);
});
afterEach(async () => {
  for (const c of controllers.splice(0)) await c.stop();
  closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.resetAdmissionForFixture();
});

const indexPath = () => join(DATA_DIR, "memory-index.db");
const SEGS = MEMW_SEGMENT_GATE + 2;
const RARE = "m-rare", GONE = "m-gone", GONE_MARK = "zebrafinch7781", GONE_TEXT = `harbour lantern zebrafinch ${GONE_MARK}`;
/** A legacy file whose lexical table holds SEGS segments, every document 'harbour lantern'; one more holds the rare word 'quokka' and one
 * more the words a Forget must erase. */
function legacy(path: string, entries: number) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61');
      CREATE TABLE lexical_keys(id TEXT NOT NULL,version INTEGER NOT NULL,fts_rowid INTEGER NOT NULL UNIQUE,PRIMARY KEY(id,version));
      CREATE TABLE vectors(id TEXT NOT NULL,version INTEGER NOT NULL,model TEXT NOT NULL,part INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(id,version,model,part));
      CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
      INSERT INTO lexical(lexical,rank) VALUES('automerge',0);
      INSERT INTO lexical(lexical,rank) VALUES('crisismerge',10000);`);
    const e = db.prepare("INSERT INTO entries VALUES(?,1,'s',?)"), x = db.prepare("INSERT INTO lexical(rowid,id,version,text) VALUES(?,?,1,?)"), k = db.prepare("INSERT INTO lexical_keys VALUES(?,1,?)");
    const per = Math.ceil(entries / SEGS);
    for (let i = 1; i <= entries;) { db.exec("BEGIN"); for (const end = Math.min(entries, i + per - 1); i <= end; i++) { e.run(`m${i}`, "harbour lantern"); x.run(i, `m${i}`, "harbour lantern"); k.run(`m${i}`, i); } db.exec("COMMIT"); }
    e.run(RARE, "harbour lantern quokka"); x.run(entries + 1, RARE, "harbour lantern quokka"); k.run(RARE, entries + 1);
    e.run(GONE, GONE_TEXT); x.run(entries + 2, GONE, GONE_TEXT); k.run(GONE, entries + 2);
  } finally { db.close(); }
}
/** segments of lexical; the legacy entries (by their text: a rebuild from messages.db loses them all); the documents found by the shared word. */
function look(): { segments: number | null; entries: number | null; harbour: number | null } {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(indexPath(), { readOnly: true }); db.exec("PRAGMA busy_timeout=50");
    return { segments: structureSegments(db.prepare("SELECT block FROM lexical_data WHERE id=10").get()?.block as Uint8Array | undefined),
      entries: Number(db.prepare("SELECT count(*) AS n FROM entries WHERE text LIKE 'harbour lantern%'").get()?.n ?? 0),
      harbour: Number(db.prepare("SELECT count(*) AS n FROM lexical WHERE lexical MATCH 'harbour'").get()?.n ?? 0) };
  } catch { return { segments: null, entries: null, harbour: null }; } finally { try { db?.close(); } catch { /* closed */ } }
}
const aside = () => readdirSync(DATA_DIR).filter(f => f.startsWith("memory-index.db.corrupt-"));
type Child = { pid?: number; on(e: string, f: (m: Record<string, unknown>) => void): void; stderr?: { on(e: string, f: (b: Buffer) => void): void } | null } & object;
/** Watches the controller's helper(s): stop messages, OVER_RESERVE lines (kind, rise and reserve), helper disk writes and peak memory. */
function watch(controller: MemoryWorkerController) {
  const s = { helpers: [] as Child[], stops: [] as unknown[], over: [] as Array<{ kind: string; rise: number; reserve: number }>, stderr: [] as string[], writeBytes: 0, hwmKb: 0 };
  const timer = setInterval(() => {
    const child = Reflect.get(controller, "child") as Child | null;
    if (child && !s.helpers.includes(child)) {
      s.helpers.push(child);
      child.on("message", m => { if (m?.type === "index-stop") s.stops.push({ seq: m.seq, reason: m.reason, kind: m.kind }); });
      child.stderr?.on("data", b => {
        const t = String(b);
        for (const m of t.matchAll(/MEMORY_INDEX_OVER_RESERVE kind=(\w+) seq=\d+ rise=(\d+) reserve=(\d+)/g)) s.over.push({ kind: m[1], rise: Number(m[2]), reserve: Number(m[3]) });
        if (s.stderr.length < 200) s.stderr.push(t.slice(0, 300));
      });
    }
    if (child?.pid) try {
      const io = /write_bytes:\s*(\d+)/.exec(readFileSync(`/proc/${child.pid}/io`, "utf8")); if (io) s.writeBytes = Math.max(s.writeBytes, Number(io[1]));
      const hwm = /VmHWM:\s*(\d+)/.exec(readFileSync(`/proc/${child.pid}/status`, "utf8")); if (hwm) s.hwmKb = Math.max(s.hwmKb, Number(hwm[1]));
    } catch { /* helper gone */ }
  }, 5);
  return { s, done: () => clearInterval(timer) };
}
const stopText = (s: ReturnType<typeof watch>["s"]) => s.stderr.filter(t => t.includes("WAL_OVER") || t.includes("rise_over")).join("|").slice(0, 400);
async function untilMerged(s: ReturnType<typeof watch>["s"], t0: number, onTick?: () => Promise<void>) {
  for (;;) {
    const l = look();
    expect(s.stops, `a helper write stopped the index (${stopText(s)})`).toEqual([]);
    if (l.segments !== null && l.segments <= MEMW_SEGMENT_GATE) return;
    expect(performance.now() - t0, `lexical not back under the gate (segments ${l.segments})`).toBeLessThan(1_800_000);
    await onTick?.();
    await new Promise(done => setTimeout(done, 1000));
  }
}
const search = (c: MemoryWorkerController, query: string) => c.search({ query, scopeIds: ["s"], policyRevision: 0, deletionEpoch: 0, historical: false, cursor: "", limit: 5, semantic: false } as Parameters<MemoryWorkerController["search"]>[0], new AbortController().signal);

it("W-MERGEOVER-1026 a merge over its estimate but under the hard line is counted and goes on: no stop, no set-aside, every entry found", async () => {
  legacy(indexPath(), SIZE);
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  const w = watch(controller), waits: number[] = [];
  appendMessage("fixture-thread", { id: "fixture-message-1", at: 1, role: "user", kind: "text", text: "Remember the backfill fixture preference." });
  const t0 = performance.now();
  try {
    controller.start(); controller.wake();
    // A search sent every second while the merges run, as a chat turn's recall would: its wait is the turn's wait on the helper.
    await untilMerged(w.s, t0, async () => { const q0 = performance.now(); await search(controller, "quokka").catch(() => null); waits.push(performance.now() - q0); });
    const after = look();
    expect(w.s.stops, "no stop").toEqual([]);
    expect(w.s.over.length, "a merge did write more log than its reserve (the case under test ran)").toBeGreaterThan(0);
    expect(aside(), "the index was not set aside").toEqual([]);
    expect(after.entries, "every legacy entry is still in the index file (no rebuild)").toBe(SIZE + 2);
    expect(after.harbour, "every entry is still found by its shared word").toBe(SIZE + 2);
    expect(w.s.helpers.length, "one helper did it all").toBe(1);
  } finally {
    w.done();
    const top = w.s.over.reduce((a, o) => (o.rise > a.rise ? o : a), { kind: "", rise: 0, reserve: 0 });
    const perDoc = top.rise / (SIZE + 2);
    console.log(`MERGEOVER n=${SIZE} s=${Math.round((performance.now() - t0) / 1000)} overs=${w.s.over.length} topRise=${top.rise} reserve=${top.reserve} xEstimate=${top.reserve ? (top.rise / top.reserve).toFixed(2) : "-"} hardLine=${MEMW_C_BYTES} xHardLine=${(top.rise / MEMW_C_BYTES).toFixed(3)} hardLineAtN~${perDoc ? Math.round(MEMW_C_BYTES / perDoc) : "-"} helperWriteBytes=${w.s.writeBytes} helperPeakRssKb=${w.s.hwmKb} searches=${waits.length} longestSearchWaitMs=${Math.round(Math.max(0, ...waits))} stops=${JSON.stringify(w.s.stops)} aside=${aside().length} indexBytes=${statSync(indexPath()).size}`);
  }
}, 2_400_000);

it("W-MERGEOVER-KILL-1026 a helper killed while an oversize merge writes its log starts again with nothing lost and no rebuild", async () => {
  legacy(indexPath(), SIZE);
  appendMessage("fixture-thread", { id: "fixture-message-1", at: 1, role: "user", kind: "text", text: "Remember the backfill fixture preference." });
  const first = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(first);
  const w1 = watch(first), t0 = performance.now();
  let killed = 0, walAtKill = 0;
  first.start(); first.wake();
  // Kill the helper (its exact pid) once the log has grown past the merge reserve (the first oversize merge is writing), else at the
  // first OVER_RESERVE line (the merge committed, its check just run).
  const reserve = indexStepFrames(4096, ioGrantSnapshot().pageSize, helperStepBudget()) * (4096 + 24);
  for (;;) {
    const child = Reflect.get(first, "child") as Child | null;
    let wal = 0; try { wal = statSync(`${indexPath()}-wal`).size; } catch { /* none yet */ }
    if (child?.pid && (wal > reserve || w1.s.over.length > 0)) { walAtKill = wal; process.kill(child.pid, "SIGKILL"); killed = child.pid; break; }
    expect(w1.s.stops, `stopped before the kill (${stopText(w1.s)})`).toEqual([]);
    expect(look().segments ?? SEGS, "merged with no oversize step to kill").toBeGreaterThan(MEMW_SEGMENT_GATE);
    expect(performance.now() - t0).toBeLessThan(1_200_000);
    await new Promise(done => setTimeout(done, 2));
  }
  w1.done(); await first.stop(); controllers.splice(controllers.indexOf(first), 1);
  const second = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(second);
  const w2 = watch(second), t1 = performance.now();
  try {
    second.start(); second.wake();
    await untilMerged(w2.s, t1);
    const after = look();
    expect(aside(), "the index was not set aside").toEqual([]);
    expect(after.entries, "nothing lost (no rebuild)").toBe(SIZE + 2);
    expect(after.harbour, "every entry is still found").toBe(SIZE + 2);
  } finally { w2.done(); console.log(`MERGEOVER-KILL n=${SIZE} killedPid=${killed} walAtKill=${walAtKill} oversBeforeKill=${w1.s.over.length} oversAfter=${w2.s.over.length} stops=${JSON.stringify(w2.s.stops)} aside=${aside().length} entries=${look().entries} s=${Math.round((performance.now() - t1) / 1000)}`); }
}, 2_400_000);

// The open classification (index-debt-ceiling.ts classifyIndexLog, run before the open check when the helper is enforced): one row per kind
// and line. A row of any kind over its reserve but under the hard line is no damage (MAIN 2026-12-16); past C every kind is damage.
it.each([
  ...["merge", "tier", "group", "fill", "delete", "open", "seal"].map(kind => ({ kind, rise: 16 * 1024 * 1024, damaged: false })),
  ...["merge", "fill", "group"].map(kind => ({ kind, rise: MEMW_C_BYTES + INDEX_FRAME_BYTES, damaged: true })),
])("W-MERGEOVER-OPEN-1026 a $kind row with a rise of $rise bytes over a 2.3 MB reserve: damaged=$damaged", ({ kind, rise, damaged }) => {
  const log = Math.ceil(rise / INDEX_FRAME_BYTES), c = classifyIndexLog({ shm: { mxFrame: log, nBackfill: 0 }, header: { valid: true, id: "g1" },
    walBytes: 32 + log * INDEX_FRAME_BYTES, row: { Lb: 32, reserve: 2_303_080, idb: "g1", kind } as never, cBytes: MEMW_C_BYTES, page: 4096, sameGeneration: (a, b) => a === b });
  expect(c.state === "DM", JSON.stringify(c)).toBe(damaged);
});

/** The postings fill: entries still listed, postings_below present, and the entries whose shared word has its posting. */
function fillState(): { todo: number; below: boolean; posted: number } | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(indexPath(), { readOnly: true }); db.exec("PRAGMA busy_timeout=50");
    return { todo: Number(db.prepare("SELECT count(*) AS n FROM posting_todo").get()?.n ?? 0),
      below: db.prepare("SELECT 1 FROM index_meta WHERE key='postings_below'").get() !== undefined,
      posted: Number(db.prepare("SELECT count(*) AS n FROM postings WHERE term='harbour'").get()?.n ?? 0) };
  } catch { return null; } finally { try { db?.close(); } catch { /* closed */ } }
}
const bytes = (file: string) => existsSync(file) ? readFileSync(file) : Buffer.alloc(0);

// W-FILLOVER-1026 (MAIN 2026-12-16 item 3): after the merges, the postings fill (index.ts fillScope, kind fill) runs to the end with a
// kill (exact pid) of the helper in the middle of it and a restart: no stop, no set-aside, no rebuild, every entry found by its posting.
// Then, on the same file, the rare word finds its entry first and a Forget scrubs its words from the file bytes. The searches sent every
// second go through the controller to the helper (no reader view: the helper answers between its steps); their wait is the chat's wait.
it("W-FILLOVER-1026 the postings fill runs to the end through a kill and restart: no stop, no rebuild, every entry found; then a rare word and a Forget", async () => {
  legacy(indexPath(), SIZE);
  appendMessage("fixture-thread", { id: "fixture-message-1", at: 1, role: "user", kind: "text", text: "Remember the backfill fixture preference." });
  const waits: number[] = [], t0 = performance.now();
  const first = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(first);
  const w1 = watch(first);
  let killed = 0, postedAtKill = 0, w2: ReturnType<typeof watch> | null = null;
  const timed = async (c: MemoryWorkerController) => { const q0 = performance.now(); await search(c, "quokka").catch(() => null); waits.push(performance.now() - q0); };
  try {
    first.start(); first.wake();
    for (;;) {
      expect(w1.s.stops, `a helper write stopped the index before the kill (${stopText(w1.s)})`).toEqual([]);
      const f = fillState(), child = Reflect.get(first, "child") as Child | null;
      if (f && child?.pid && f.posted >= SIZE / 2 && f.todo > 0) { postedAtKill = f.posted; process.kill(child.pid, "SIGKILL"); killed = child.pid; break; }
      expect(f?.posted ?? 0, "the fill finished with no kill in its middle").toBeLessThan(SIZE + 2);
      expect(performance.now() - t0, "fill not half done").toBeLessThan(2_400_000);
      await timed(first); await new Promise(done => setTimeout(done, 1000));
    }
    w1.done(); await first.stop(); controllers.splice(controllers.indexOf(first), 1);
    const second = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(second);
    w2 = watch(second); second.start(); second.wake();
    for (;;) {
      expect(w2.s.stops, `a helper write stopped the index after the restart (${stopText(w2.s)})`).toEqual([]);
      const f = fillState();
      if (f && f.todo === 0 && !f.below && f.posted === SIZE + 2) break;
      expect(performance.now() - t0, `fill not complete (${JSON.stringify(f)})`).toBeLessThan(2_400_000);
      await timed(second); await new Promise(done => setTimeout(done, 1000));
    }
    const after = look();
    expect(aside(), "the index was not set aside").toEqual([]);
    expect(after.entries, "every legacy entry is still in the index file (no rebuild)").toBe(SIZE + 2);
    expect(after.harbour, "every entry is still found by its shared word").toBe(SIZE + 2);
    await second.stop(); controllers.splice(controllers.indexOf(second), 1);
    const index = await openTestIndex(indexPath());
    try {
      await put(index, [{ id: GONE, version: 1, scopeId: "s", text: GONE_TEXT, deleted: true }]);
      let scrubbed = false;
      for (let step = 0; step < 25_000 && !scrubbed; step++) { scrubbed = await index.scrubDeleted(); if (!scrubbed && index.scrubBlocked) await workerTick(index); }
      expect(scrubbed, "the Forget's scrub finished").toBe(true);
      const allowed = [RARE, GONE, "m1", "m2", `m${SIZE}`].map(id => ({ id, version: 1 }));
      expect(index.search("quokka", allowed, null, "fixture", 5).hits[0]?.id, "the rare word finds its entry first").toBe(RARE);
      expect(index.search("zebrafinch", allowed, null, "fixture", 5).hits.length, "the forgotten entry is not found").toBe(0);
    } finally { await closeSealed(index); }
    for (const path of [indexPath(), `${indexPath()}-wal`, `${indexPath()}-shm`]) expect(bytes(path).includes(Buffer.from(GONE_MARK)), `${path} still holds the forgotten words`).toBe(false);
  } finally {
    w1.done(); w2?.done();
    const over = [...w1.s.over, ...(w2?.s.over ?? [])], fills = over.filter(o => o.kind === "fill");
    const topFill = fills.reduce((a, o) => (o.rise > a.rise ? o : a), { kind: "", rise: 0, reserve: 0 });
    console.log(`FILLOVER n=${SIZE} s=${Math.round((performance.now() - t0) / 1000)} killedPid=${killed} postedAtKill=${postedAtKill} overs=${JSON.stringify(over.reduce<Record<string, number>>((a, o) => ({ ...a, [o.kind]: (a[o.kind] ?? 0) + 1 }), {}))} topFillRise=${topFill.rise} xReserve=${topFill.reserve ? (topFill.rise / topFill.reserve).toFixed(2) : "-"} xHardLine=${(topFill.rise / MEMW_C_BYTES).toFixed(3)} helperWriteBytes=${w1.s.writeBytes + (w2?.s.writeBytes ?? 0)} helperPeakRssKb=${Math.max(w1.s.hwmKb, w2?.s.hwmKb ?? 0)} searches=${waits.length} longestSearchWaitMs=${Math.round(Math.max(0, ...waits))} stops=${JSON.stringify([...w1.s.stops, ...(w2?.s.stops ?? [])])} aside=${aside().length} fill=${JSON.stringify(fillState())}`);
  }
}, 3_000_000);

// W-OVERKIND-1026 (MAIN 2026-12-16 item 1, every kind, every place that judges a rise): through the production writer (IndexWal.write,
// check, the open rule of openCheck) a step of each kind writes 3 MiB under a 1 MiB reserve. After a commit (commitCheck), after a failed
// attempt that leaves a 3 MiB tail (liveCheck) and at the next open with the check never run (open rule): counted, no stop. Past the hard
// line the same write still stops.
const MiB = 1024 * 1024, opened: OpenedIndexWal[] = [];
const walRows = (db: DatabaseSync, bytes: number) => { db.exec("CREATE TABLE IF NOT EXISTS t(x BLOB)"); const put = db.prepare("INSERT INTO t VALUES(randomblob(?))"); for (let left = bytes; left > 0; left -= 4000) put.run(Math.min(4000, left)); };
async function walOpen(path: string): Promise<OpenedIndexWal> { const o = openIndexWal(path, { charge: async () => true }); opened.push(o); if (o.verdict.state !== "stopped") o.verdict = await o.wal.openCheck(); return o; }
const walFile = () => join(mkdtempSync(join(tmpdir(), "memw-overkind-")), "memory-index.db");
const KINDS: WalKind[] = ["fill", "delete", "open", "merge", "tier", "group"];
it.each(KINDS)("W-OVERKIND-1026 a %s step over its reserve under the hard line: counted, no stop, after the commit, after a failed attempt and at the next open", async kind => {
  walTestHooks.exit = (code: number) => { throw new Error(`exit ${code}`); };
  try {
    const commit = await walOpen(walFile()), w = commit.wal as IndexWalWriter;
    w.write(kind, MiB, () => walRows(commit.writable, 3 * MiB));
    const stop = await w.check().then(() => "none", (e: Error) => e.name);
    expect({ stop, stopped: w.stopped, over: w.counters.over_reserve }, "commitCheck: counted, not stopped").toEqual({ stop: "none", stopped: false, over: 1 });
    const lpath = walFile(), live = await walOpen(lpath), lw = live.wal as IndexWalWriter;
    expect(() => lw.write(kind, MiB, () => { throw new Error("SQLITE_FULL"); })).toThrow("SQLITE_FULL");
    truncateSync(`${lpath}-wal`, statSync(`${lpath}-wal`).size + 3 * MiB);
    const liveStop = await lw.check().then(() => "none", (e: Error) => e.name);
    expect({ stop: liveStop, stopped: lw.stopped, over: lw.counters.over_reserve }, "liveCheck: counted, not stopped").toEqual({ stop: "none", stopped: false, over: 1 });
    const path = walFile(), first = await walOpen(path);
    first.wal.write(kind, MiB, () => walRows(first.writable, 3 * MiB)); // the helper dies before the check: no checkpoint, no close
    const reopened = await walOpen(path);
    expect(reopened.verdict, "open rule: the next open is writable").toEqual({ state: "writable" });
    expect((reopened.wal as IndexWalWriter).counters.over_reserve, "open rule: counted").toBe(1);
    const hard = await walOpen(walFile()), hw = hard.wal as IndexWalWriter;
    hw.write(kind, MiB, () => walRows(hard.writable, MEMW_C_BYTES + MiB));
    await expect(hw.check(), "past the hard line the step still stops").rejects.toThrow(WalStop);
  } finally {
    delete walTestHooks.exit;
    for (const o of opened.splice(0)) { try { (o.wal as IndexWalWriter).closeForQuarantine(); } catch { /* closed */ } }
  }
}, 120_000);
