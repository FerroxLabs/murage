// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1026-g04mfix (MAIN-RULING :43589 (C), scope :43600, real-route order :43652); the Forget = forget.ts via the
// memory route (settings.ts memoryOwnerRoute); its index batch = worker-controller.ts -> the real forked helper (worker.ts) -> index.ts
// applyBatch; the deletion scrub = index.ts scrubDeleted; rulings = MAIN. OPEN NO-OWNER none.
// The real offline Forget route: the owner's Forget through the memory route, the revocation runner, the controller and the REAL helper it
// forks. Is the in-place delete what takes the forgotten words out of the raw lexical tables and file bytes, before any scrub merge runs?
// The helper's only fixture is its preload: the moment a deletion scrub step is owed it is SIGKILLed (a crash before the scrub), so the
// merge never runs; the same holds through a restart (a second controller and helper on the same files). Cases: N=10, N=1000, a file an
// older build left with FTS5 secure-delete off, and a file that carries an inherited restart merge debt (merge_owed). Fixture words only.
import type { ChildProcess, ForkOptions } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { holdingApart } from "../testing/read-apart.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { closeSealed, openTestIndex, put, settleIndex, workerTick } from "./testing/open-index.ts";
import { bgFrames, indexDebtTestHooks } from "./index-debt-ceiling.ts";
import { structureSegments } from "./memw-steps.ts";
import { agePhase } from "./age-index.ts";
import { freshDataDir, ROSTER } from "./testing/recall-fixture.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const fixture = vi.hoisted(() => ({ preload: "" }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    return actual.fork(file, args, fixture.preload ? { ...options, execArgv: [...options.execArgv!, "--import", fixture.preload] } : options);
  } };
});

/** Every forgotten word ends in TAIL; its first three letters differ per record, so FTS5 prefix compression never folds TAIL away. */
const TAIL = "qzxroutemark";
const FILLER = 512;
const indexFile = () => join(DATA_DIR, "memory-index.db");
const kills = () => join(DATA_DIR, "scrub-kills");
const word = (n: number) => [2, 1, 0].map(p => String.fromCharCode(97 + Math.floor(n / 26 ** p) % 26)).join("") + TAIL;
let controller: MemoryWorkerController | null = null;

afterEach(async () => { fixture.preload = ""; await controller?.stop(); controller = null; stopMemoryRevocation(); closeMemoryIndexReader(); closeDatabase(); });

function meta(key: string): string | undefined {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  try { const row = db.prepare("SELECT value FROM index_meta WHERE key=?").get(key); return row ? String(row.value) : undefined; }
  finally { db.close(); }
}
/** Rows of every lexical table (FTS5 shadow tables included) holding TAIL in any column, read raw. */
function lexicalRows(): string[] {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  const tail = Buffer.from(TAIL), found: string[] = [];
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'lexical%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
    expect(tables).toContain("lexical_data");
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>) {
        for (const [column, value] of Object.entries(row)) {
          const bytes = value instanceof Uint8Array ? Buffer.from(value) : typeof value === "string" ? Buffer.from(value) : null;
          if (bytes?.includes(tail)) found.push(`${table}.${column}`);
        }
      }
    }
    return found;
  } finally { db.close(); }
}
/** The index file, its WAL and its SHM, read as bytes: any copy of a forgotten word on any page (free pages and log frames included). */
const fileBytes = () => holdingApart(["", "-wal", "-shm"].map(s => indexFile() + s), TAIL).map(file => basename(file));
const scrubKills = () => existsSync(kills()) ? readFileSync(kills(), "utf8").split("\n").filter(Boolean).length : 0;
/** The scrub never ran: its debt is the untouched 'merge' and no merge was ever started. */
function scrubSkipped(): void {
  expect(meta("delete_scrub_owed")).toBe("merge");
  expect(meta("delete_scrub_merge")).toBeUndefined();
  expect(meta("delete_scrub_merges")).toBeUndefined();
}
/** The helper's preload: the first time a deletion scrub step is owed, record it and SIGKILL the helper before the step runs. */
function armScrubKill(): void {
  const script = join(DATA_DIR, "scrub-kill.mjs");
  writeFileSync(script, `
    import fs from "node:fs";
    import { MemoryIndex } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const scrub = MemoryIndex.prototype.scrubDeleted;
    MemoryIndex.prototype.scrubDeleted = async function () {
      if (this.deletionScrubPending()) { fs.appendFileSync(${JSON.stringify(kills())}, "kill\\n"); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); }
      return scrub.call(this);
    };
  `);
  fixture.preload = pathToFileURL(script).href;
}
/** The product's seal (open, then close with its checkpoint), as a helper exit leaves the file; the scrub is never stepped here. */
async function sealed(): Promise<void> { await closeSealed(await openTestIndex(indexFile())); scrubSkipped(); }
async function startUntilKilled(kills: number): Promise<void> {
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.waitFor(() => expect(scrubKills(), "the real helper reached the owed scrub").toBeGreaterThanOrEqual(kills), { timeout: 120_000, interval: 100 });
  await controller.stop();
  controller = null;
}

it.each([
  { n: 10, file: "current" }, { n: 1000, file: "current" },
  // A file an older build left with FTS5 secure-delete off on its word table (the helper's open turns it on again, index.ts openStep).
  { n: 10, file: "legacy-secure-delete-off" },
  // A file that carries an inherited merge debt (a restart or a downgrade left merge_owed; index.ts setMergeOwed keeps it conservative).
  { n: 10, file: "owed-restart-debt" },
] as const)("the owner's Forget of $n records on the real route ($file file) leaves no forgotten word in the raw lexical tables or file bytes before any scrub merge, live and after a restart", async ({ n, file }) => {
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const ids = Array.from({ length: n }, (_, k) => `forget-${String(k).padStart(4, "0")}`);
  const rows = [
    ...Array.from({ length: FILLER }, (_, k) => ({ id: `filler-${k}`, text: Array.from({ length: 24 }, (_, w) => `fillerterm${k}part${w}`).join(" ") })),
    ...ids.map((id, k) => ({ id, text: `${word(k)} fixture note` })),
  ];
  // An installed store: the records in memory, already indexed by an earlier helper (their receipts say so), and the index sealed.
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',0,0)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)");
  db.exec("BEGIN"); for (const row of rows) { record.run(row.id, scope, row.text); receipt.run(row.id); } db.exec("COMMIT");
  const index = await openTestIndex(indexFile());
  for (let at = 0; at < rows.length; at += 16) await put(index, rows.slice(at, at + 16).map(r => ({ id: r.id, version: 1, scopeId: scope, text: r.text, deleted: false })));
  await closeSealed(index);
  {
    const raw = new DatabaseSync(indexFile());
    try {
      if (file === "legacy-secure-delete-off") raw.exec("INSERT INTO lexical(lexical,rank) VALUES('secure-delete',0)");
      if (file === "owed-restart-debt") raw.exec("INSERT OR REPLACE INTO index_meta VALUES('merge_owed','1')");
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      if (file === "legacy-secure-delete-off") expect(Number(raw.prepare("SELECT v FROM lexical_config WHERE k='secure-delete'").get()?.v ?? 0), "fixture: the word table has secure-delete off").toBe(0);
    } finally { raw.close(); }
  }
  // Control: the method sees the words while they are held.
  expect(lexicalRows().length).toBeGreaterThan(0);
  expect(fileBytes()).toContain("memory-index.db");
  expect(meta("delete_scrub_owed"), "fixture: no scrub owed before the Forget").toBeUndefined();

  // The owner's Forget, one record at a time, through the memory route; the revocation runner finishes each Forget's job.
  for (const id of ids) await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "record", id }, ownerMemoryTicket(), ROSTER);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
  // The controller sends the deleted rows to the real helper; it writes them and is killed when its scrub comes due.
  armScrubKill();
  await startUntilKilled(1);
  const left = new DatabaseSync(indexFile(), { readOnly: true });
  try { expect(Number(left.prepare("SELECT count(*) AS n FROM entries WHERE id LIKE 'forget-%'").get()!.n), "the Forget's batch reached the index").toBe(0); } finally { left.close(); }
  scrubSkipped();
  // Live, as the killed helper left the files: the committed lexical tables (WAL included).
  expect(lexicalRows()).toEqual([]);
  // Sealed by the product's own close (its checkpoint copies the WAL over the old page images; no scrub step runs): every byte of the file.
  await sealed();
  expect(fileBytes()).toEqual([]);

  // Restart: a new controller forks a new helper on the same files; it opens the index and is killed again when the scrub comes due.
  await startUntilKilled(2);
  scrubSkipped();
  expect(lexicalRows()).toEqual([]);
  await sealed();
  expect(fileBytes()).toEqual([]);
}, 600_000);

/** Raw lexical rows holding TAIL, grouped by the word-table copy they belong to (lexical, lexical_age, lexical_retired). */
const copyOf = (hit: string) => hit.startsWith("lexical_retired") ? "lexical_retired" : hit.startsWith("lexical_age") ? "lexical_age" : "lexical";
const copies = () => [...new Set(lexicalRows().map(copyOf))].sort();
function phaseOf(): string | null { const db = new DatabaseSync(indexFile(), { readOnly: true }); try { return agePhase(db); } finally { db.close(); } }

// Per word-table copy (:43652): the staged age bulk keeps a second copy of each record's words while it runs, in lexical_age (fill) or
// lexical_retired (retiring, after the cut renamed the old lexical). The helper's open sets FTS5 secure-delete on lexical only (index.ts
// openStep); the staged bulk's start step creates lexical_age without it (age-index.ts startStep), and lexical_retired keeps what lexical
// had at the cut: on for a cut this build made, off for one an older build made. A copy at secure-delete off is NOT erased in place: its
// words stay in the raw tables and bytes until the full scrub merge, so a row with such a copy keeps the full scrub.
it.each([
  { stage: "fill", held: "lexical_age", erased: false },
  { stage: "retiring", held: "lexical_retired", erased: true },
  { stage: "retiring-legacy-secure-delete-off", held: "lexical_retired", erased: false },
] as const)("the owner's Forget on the real route with a $held copy ($stage) leaves erased=$erased before any scrub merge, live and after a restart", async ({ stage, held, erased }) => {
  const n = 10;
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const ids = Array.from({ length: n }, (_, k) => `forget-${String(k).padStart(4, "0")}`);
  const rows = [
    ...Array.from({ length: FILLER }, (_, k) => ({ id: `filler-${k}`, text: Array.from({ length: 24 }, (_, w) => `fillerterm${k}part${w}`).join(" ") })),
    ...ids.map((id, k) => ({ id, text: `${word(k)} fixture note` })),
  ];
  // The records in memory with distinct created_at (their age keys; the forgotten ones newest, so the fill copies them first), indexed.
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',0,?)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)");
  db.exec("BEGIN"); rows.forEach((row, k) => { record.run(row.id, scope, row.text, k + 1); receipt.run(row.id); }); db.exec("COMMIT");
  let index = await openTestIndex(indexFile());
  for (let at = 0; at < rows.length; at += 16) await put(index, rows.slice(at, at + 16).map(r => ({ id: r.id, version: 1, scopeId: scope, text: r.text, deleted: false })));
  await closeSealed(index);
  // An index an older build wrote: its word rowids in projection order, not yet in age order (the staged bulk is owed).
  { const raw = new DatabaseSync(indexFile()); try { raw.exec("DELETE FROM index_meta WHERE key IN ('lexical_rowids','lexical_generation')"); raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { raw.close(); } }
  // The staged bulk, as the helper runs it (worker tick, then one fill step when the worker would), until the stage this case needs.
  index = await openTestIndex(indexFile());
  for (let step = 0; step < 5_000; step++) {
    const tick = await workerTick(index);
    if (!tick.fillMayRun) continue;
    const r = index.fillAgeIndex(db, {});
    if (stage === "fill" ? r.phase === "fill" && r.copied > 0 : Boolean(r.cutover)) break;
  }
  await settleIndex(index);
  await closeSealed(index);
  expect(phaseOf(), "fixture: the staged bulk stands at the case's stage").toBe(stage === "fill" ? "fill" : "retiring");
  {
    const raw = new DatabaseSync(indexFile());
    try {
      const copy = held === "lexical_age" ? "lexical_age_keys" : "lexical_retired_keys";
      const stagedCopies = held === "lexical_age" ? "SELECT count(*) AS n FROM lexical_age WHERE id LIKE 'forget-%'" : `SELECT count(*) AS n FROM ${copy} WHERE id LIKE 'forget-%'`;
      expect(Number(raw.prepare(stagedCopies).get()!.n), `fixture: every forgotten record has a ${held} copy`).toBe(n);
      if (stage === "retiring-legacy-secure-delete-off") {
        raw.exec("INSERT INTO lexical_retired(lexical_retired,rank) VALUES('secure-delete',0)");
        expect(Number(raw.prepare("SELECT v FROM lexical_retired_config WHERE k='secure-delete'").get()?.v ?? 0), "fixture: the retired copy has secure-delete off").toBe(0);
      }
      // Hold the staged bulk where it stands in the helper too: its loop waits while the record keys are rebuilding (worker.ts recordKeysReady).
      db.exec("UPDATE memory_record_keys_build SET ready=0");
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { raw.close(); }
  }
  // Control: the method sees the words, in the case's copy too, while they are held.
  expect(copies()).toContain(held);
  expect(fileBytes()).toContain("memory-index.db");
  expect(meta("delete_scrub_owed"), "fixture: no scrub owed before the Forget").toBeUndefined();

  for (const id of ids) await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "record", id }, ownerMemoryTicket(), ROSTER);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
  armScrubKill();
  await startUntilKilled(1);
  const left = new DatabaseSync(indexFile(), { readOnly: true });
  try { expect(Number(left.prepare("SELECT count(*) AS n FROM entries WHERE id LIKE 'forget-%'").get()!.n), "the Forget's batch reached the index").toBe(0); } finally { left.close(); }
  expect(phaseOf(), "the helper left the staged bulk at the case's stage").toBe(stage === "fill" ? "fill" : "retiring");
  scrubSkipped();
  // Live: the main copy is always erased in place; the staged copy is erased exactly when its table has FTS5 secure-delete on.
  expect(copies()).toEqual(erased ? [] : [held]);
  await sealed();
  expect(fileBytes().length > 0).toBe(!erased);

  await startUntilKilled(2);
  scrubSkipped();
  expect(copies()).toEqual(erased ? [] : [held]);
  await sealed();
  expect(fileBytes().length > 0).toBe(!erased);
}, 600_000);

/** Words FTS5 keeps in full as a leaf page's key in lexical_idx: the key is the shortest prefix past the previous page's last term,
 * and neighbouring words here differ only in their last letter, so a page key is a whole word. */
function pageKeyWords(words: readonly string[], table = "lexical"): string[] {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  try {
    const keys = new Set((db.prepare(`SELECT term FROM ${table}_idx`).all() as Array<{ term: Uint8Array }>).map(r => Buffer.from(r.term).subarray(1).toString("latin1")));
    return words.filter(w => keys.has(w));
  } finally { db.close(); }
}
/** Raw lexical rows (FTS5 shadow tables included) holding any of the given whole words. */
function rowsHolding(words: readonly string[]): string[] {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  const found: string[] = [], needles = words.map(w => [w, Buffer.from(w)] as const);
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'lexical%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>) {
        for (const [column, value] of Object.entries(row)) {
          const bytes = value instanceof Uint8Array ? Buffer.from(value) : typeof value === "string" ? Buffer.from(value) : null;
          for (const [w, needle] of needles) if (bytes?.includes(needle)) found.push(`${table}.${column}:${w}`);
        }
      }
    }
    return found;
  } finally { db.close(); }
}

// Rev 4 follows the real offline Forget all the way to a checked merge and TRUNCATE. Fixture controls keep the page key alive
// until it reaches that path, including the rollover that retires a version before the owner explicitly forgets another record.
type WordTable = "lexical" | "lexical_age" | "lexical_retired";
type ScrubCase = {
  row: string;
  shape?: "several" | "in-progress" | "rolled" | "rolled-several" | "empty" | "token-free" | "large";
  table?: WordTable;
  secureOff?: boolean;
  writes?: number;
  page16?: boolean;
  pages?: number; truncateMarker?: boolean; targetOnly?: boolean;
  crash?: "committed" | "in-transaction";
  legacy?: "merge" | "truncate";
};
const SEED = "lexscrubseed";
const traceFile = () => join(DATA_DIR, "scrub-trace");
type Trace = { table?: string; open?: boolean; frames?: number; reserve?: number; rank?: number; drain?: boolean; seed?: boolean; crash?: string; writes?: number; legacy?: string; committed?: boolean; reused?: number[]; error?: string; owedAfterForget?: string; targetLeft?: boolean; armRefused?: boolean };
const traces = (): Trace[] => existsSync(traceFile()) ? readFileSync(traceFile(), "utf8").trim().split("\n").map(line => JSON.parse(line) as Trace) : [];
const letters = (n: number, width: number) => Array.from({ length: width }, (_, k) => String.fromCharCode(97 + Math.floor(n / 26 ** (width - k - 1)) % 26)).join("");
function readIndex<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(indexFile(), { readOnly: true, timeout: 1_000 });
  try { return read(db); } finally { db.close(); }
}
function editFixture(edit: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(indexFile());
  try {
    db.exec("PRAGMA secure_delete=ON");
    edit(db);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
}
const segments = (table: WordTable) => readIndex(db => structureSegments(db.prepare(`SELECT block FROM ${table}_data WHERE id=10`).get()?.block as Uint8Array));
const optimize = (table: WordTable) => editFixture(db => db.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`));

function armScrubTrace(test: ScrubCase, scope: string): void {
  const script = join(DATA_DIR, "scrub-trace.mjs");
  const url = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
  writeFileSync(script, `
    import fs from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { MemoryIndex } from ${url("./index.ts")};
    import { indexDebtTestHooks } from ${url("./index-debt-ceiling.ts")};
    import { ensureIoMeter } from ${url("../io-meter.ts")};
    import { frameBytes } from ${url("./memw-steps.ts")};
    import { runtimeMergeWalBytes } from ${url("./index-wal.ts")};
    const cfg = ${JSON.stringify(test)}, scope = ${JSON.stringify(scope)}, file = ${JSON.stringify(indexFile())};
    const trace = value => fs.appendFileSync(${JSON.stringify(traceFile())}, JSON.stringify(value) + "\\n");
    if (cfg.page16) {
      // Only the reported OS page size is simulated. The native meter, checked writer and helper lifecycle still run.
      indexDebtTestHooks.page = 16384;
      if (!ensureIoMeter()) throw new Error("fixture requires the native I/O meter");
      const meter = globalThis[Symbol.for("murage.io.application-meter")];
      const native = meter.addon;
      meter.addon = Object.create(native, { ioGrantSnapshot: { value: () => ({ ...native.ioGrantSnapshot(), pageSize: 16384 }) } });
    }
    const p = MemoryIndex.prototype, scrub = p.scrubDeleted, write = p.scrubWrite;
    let lastStep, gap = 0, serial = 0, legacy = cfg.legacy;
    const seen = new Map(), gone = new Map();
    const kill = (point, committed) => { trace({ crash: point, committed }); process.kill(process.pid, "SIGKILL"); };${truncateMarkerHook()}
    p.scrubWrite = function () {
      lastStep = undefined;
      if (legacy && this.meta("delete_scrub_owed") === "merge") {
        // Pre-upgrade fixture: the previous binary committed this progress, then stopped before sealing.
        this.writer.write("merge", runtimeMergeWalBytes(), put => {
          put("delete_scrub_merge", JSON.stringify({ generation: this.scrubGeneration(), table: "lexical", started: true }));
          put("delete_scrub_owed", legacy);
        });
        trace({ legacy });
        legacy = undefined;
        return false;
      }
      this.scrubStepHook = step => { lastStep = step; };
      const db = this.db, prepare = db.prepare;
      if (cfg.crash === "in-transaction") {
        const trap = (stmt, point, after) => {
          const run = stmt.run.bind(stmt);
          stmt.run = (...args) => { if (after) run(...args); kill(point, db.isTransaction); };
          return stmt;
        };
        db.prepare = function (sql) {
          const stmt = prepare.call(this, sql);
          if (/INSERT INTO lexical\\(id,version,text\\)/.test(sql)) return trap(stmt, "in-transaction", true);
          // The base has no seed; the matching interruption is just before its first merge, in the same opening transaction.
          if (/VALUES\\('merge',\\?\\)/.test(sql)) return trap(stmt, "base-in-transaction", false);
          return stmt;
        };
      } else if (cfg.pages) {
        // The real scrub merge statement, run with a smaller page count so owner writes land between partial steps.
        db.prepare = function (sql) {
          const stmt = prepare.call(this, sql);
          if (/VALUES\\('merge',\\?\\)/.test(sql)) {
            const run = stmt.run.bind(stmt);
            stmt.run = rank => run(Math.sign(rank) * cfg.pages);
          }
          return stmt;
        };
      }
      let result;
      try { result = write.call(this); }
      finally { if (cfg.crash === "in-transaction" || cfg.pages) delete db.prepare; }
      if (result === "drain" && !lastStep && !JSON.parse(this.meta("delete_scrub_merge") ?? "{}").started) trace({ drain: true });
      if (!lastStep) return result;
      const { table, rank } = lastStep;
      // Use a different SQLite connection after COMMIT, before the next scrub write or any scheduled gap work.
      const probe = new DatabaseSync(file, { readOnly: true });
      try {
        const seeds = probe.prepare("SELECT 1 FROM " + table + " WHERE id='' LIMIT 1").get();
        const ids = new Set(probe.prepare("SELECT DISTINCT segid FROM " + table + "_idx").all().map(row => row.segid));
        const old = seen.get(table) ?? new Set(), removed = gone.get(table) ?? new Set();
        for (const id of old) if (!ids.has(id)) removed.add(id);
        const reused = [...ids].filter(id => !old.has(id) && removed.has(id));
        seen.set(table, ids); gone.set(table, removed);
        const checked = JSON.parse(probe.prepare("SELECT value FROM index_meta WHERE key='wal_check'").get().value);
        const reserve = Math.ceil(checked.reserve / frameBytes(this.writer.pageSize));
        trace({ table, rank, open: rank < 0, seed: Boolean(seeds), reused, reserve, frames: this.writer.liveBound() / this.writer.pageSize });
        if (rank < 0 && cfg.crash === "committed") {
          const progress = JSON.parse(probe.prepare("SELECT value FROM index_meta WHERE key='delete_scrub_merge'").get().value);
          if (progress.started) kill("committed", true);
        }
      } finally { probe.close(); }
      return result;
    };
    // R14: the worker's arming check (worker.ts after every write batch) is the real decision; seeing it answer "nothing owed"
    // while a Forget target is still stored is the published-binary leak, so the row then goes on to check the bytes.
    const pending = p.deletionScrubPending;
    let refused = false;
    p.deletionScrubPending = function () {
      const result = pending.call(this);
      if (cfg.targetOnly && !result && !refused && this.meta("delete_scrub_target") !== undefined) { refused = true; trace({ armRefused: true }); }
      return result;
    };
    p.scrubDeleted = async function () {
      const result = await scrub.call(this); if (cfg.targetOnly && result === true && this.meta("delete_scrub_target") !== undefined) trace({ targetLeft: true });
      if (!cfg.writes || result || !lastStep || this.meta("delete_scrub_owed") !== "merge") return result;
      const writes = cfg.writes + Number(++gap === 1);
      const shortWord = n => [3, 2, 1, 0].map(k => String.fromCharCode(97 + Math.floor(n / 26 ** k) % 26)).join("");
      for (let i = 0; i < writes; i++) {
        const id = "gap-" + serial;
        const text = i === cfg.writes
          ? Array.from({ length: 800 }, (_, n) => shortWord(300000 + n)).join(" ")
          : "ownerlater" + serial + " fixture note";
        let written;
        for (let attempt = 0; attempt < 4; attempt++) {
          written = await this.applyBatch([{ id, version: 1, scopeId: scope, text, deleted: false, ageKey: 1000000 + serial }]);
          if (written.status === "done") break;
          if (!(await this.sealAndTruncate()).truncated) break;
        }
        if (written.status !== "done") { trace({ error: "gap projection " + written.reason }); break; }
        serial++;
      }
      trace({ writes: serial });
      return result;
    };
  `);
  fixture.preload = pathToFileURL(script).href;
}

async function stopScrubHelper(): Promise<void> {
  await controller!.stop();
  controller = null;
}
function startScrubHelper(): void {
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
}
const waitOptions = { timeout: 120_000, interval: 50 };

async function completeScrub(test: ScrubCase, scope: string, alreadyStarted = false): Promise<Trace[]> {
  if (!alreadyStarted) {
    armScrubTrace(test, scope);
    startScrubHelper();
  }
  if (test.crash) {
    await vi.waitFor(() => expect(traces().find(event => event.crash)?.committed, "helper reached the requested crash point").toBe(true), waitOptions);
    await stopScrubHelper();
    expect(meta("delete_scrub_completed"), "the interrupted Forget is still owed").toBeUndefined();
    expect(meta("delete_scrub_owed")).toBeDefined();
    armScrubTrace({ ...test, crash: undefined }, scope);
    startScrubHelper();
  }
  const openings = (events: Trace[]) => Math.max(0, ...["lexical", "lexical_age", "lexical_retired"].map(table => events.filter(event => event.table === table && event.open).length));
  const bound = (events: Trace[]) => 3 + Math.max(0, ...events.map(event => event.writes ?? 0)) / 64;
  await vi.waitFor(() => {
    const events = traces();
    if (events.some(event => event.error || event.seed) || openings(events) > bound(events) || meta("delete_scrub_completed") !== undefined) return;
    const owed = meta("delete_scrub_owed");
    const postingDebt = readIndex(db => Number(db.prepare("SELECT count(*) AS n FROM posting_drop").get()?.n));
    const pending = Number(database().prepare("SELECT count(*) AS n FROM memory_projection_receipts WHERE lexical_status='delete-pending'").get()?.n);
    // The base arms no lexical scrub after an oversize Forget's posting debt: check the bytes once that debt has drained.
    if (test.targetOnly ? events.some(event => event.targetLeft || event.armRefused) : test.shape === "large" && meta("delete_scrub_target") !== undefined && !owed && !postingDebt && !pending) return;
    expect(meta("delete_scrub_completed"), "the real helper completed the deletion scrub or reached the open bound " + JSON.stringify({
      owed, postingDebt, pending, last: events.at(-1),
    })).toBeDefined();
  }, waitOptions);
  await stopScrubHelper();
  const events = traces();
  console.log("scrub route", test.row, JSON.stringify({
    opens: events.filter(event => event.open).map(({ table, rank, reserve, frames }) => ({ table, rank, reserve, frames })),
    steps: events.filter(event => event.table).length,
    writeCount: Math.max(0, ...events.map(event => event.writes ?? 0)),
    reuses: events.flatMap(event => event.reused ?? []),
    crashes: events.filter(event => event.crash),
    drains: events.filter(event => event.drain).length,
  }));
  expect(events.flatMap(event => event.error ?? []), "intervening owner record projections").toEqual([]);
  expect(openings(events), "A1: scrub opens per table").toBeLessThanOrEqual(bound(events));
  expect(events.filter(event => event.seed), "S1: no seed row visible at an opening commit").toEqual([]);
  return events;
}

it.each<ScrubCase>([
  { row: "R1 one segment" },
  { row: "R2 several segments", shape: "several" },
  { row: "R2b in-progress maintenance", shape: "in-progress", page16: true },
  { row: "R3 one segment after rollover", shape: "rolled" },
  { row: "R3 control several segments after rollover", shape: "rolled-several" },
  { row: "R5 committed opening crash", crash: "committed" },
  { row: "R5 in-transaction opening crash", crash: "in-transaction" },
  { row: "R6 staged age", table: "lexical_age", secureOff: true },
  { row: "R6 secure-delete age", table: "lexical_age" },
  { row: "R6 secure-delete retired", table: "lexical_retired" },
  { row: "R6 legacy retired", table: "lexical_retired", secureOff: true },
  { row: "R6s staged age with 1 write", table: "lexical_age", secureOff: true, writes: 1 },
  { row: "R6s staged age with 3 writes", table: "lexical_age", secureOff: true, writes: 3 },
  { row: "R7 empty after Forget", shape: "empty" },
  { row: "R8 one segment with 1 write", writes: 1, page16: true },
  { row: "R8 one segment with 3 writes", writes: 3, page16: true },
  { row: "R8 in-progress with 1 write", shape: "in-progress", writes: 1, page16: true },
  { row: "R8 in-progress with 3 writes", shape: "in-progress", writes: 3, page16: true },
  { row: "R8p2 one segment 1 write", writes: 1, page16: true, pages: 2 },
  { row: "R8p2 one segment 3 writes", writes: 3, page16: true, pages: 2 },
  { row: "R8p2 in-progress 3 writes", shape: "in-progress", writes: 3, page16: true, pages: 2 },
  { row: "R10 legacy started merge", legacy: "merge" },
  { row: "R10 legacy truncate", legacy: "truncate" },
  { row: "R12 large records at 16 KiB", shape: "large", page16: true },
  { row: "Rtf token-free live records", shape: "token-free" }, ...truncateMarkerRows(),
])("$row: a settled owner Forget erases page keys from every copy and sealed file", async test => {
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const table = test.table ?? "lexical";
  const n = test.crash ? 5_000 : 1_000;
  const rolled = test.shape === "rolled" || test.shape === "rolled-several";
  const all = test.shape === "empty" || test.shape === "token-free";
  const assembling = test.shape === "in-progress";
  const keyed = (k: number) => TAIL + letters(k, 3);
  const count = assembling ? 17_000 : n;
  const filler = Array.from({ length: 40 }, (_, k) => ({
    id: `filler-${k}`, text: Array.from({ length: 24 }, (_, w) => `fillerterm${k}part${w}`).join(" "),
  }));
  const candidates = test.shape === "large"
    ? Array.from({ length: 10 }, (_, k) => ({ id: `w700-${k}`, text: Array.from({ length: 700 }, (_, w) => letters(11000 + k * 700 + w, 4)).join(" ") }))
    : Array.from({ length: count }, (_, k) => ({
      id: `${rolled ? "checkpoint:" : ""}keyed-${String(k).padStart(5, "0")}`,
      text: `${keyed(k)} fixture note${assembling ? ` filler${k % 7}` : ""}`,
    }));
  const target = { id: "forget-target", text: "forgettargetterm fixture note" };
  const later = { id: "later-0", text: "laterterm fixture note" };
  const extras = test.shape === "token-free" ? Array.from({ length: 20 }, (_, k) => ({ id: `heart-${k}`, text: "❤️" })) : [];
  const original = [...(assembling || test.shape === "large" ? [] : filler), ...candidates, ...extras, ...(rolled ? [target] : [])];
  const rows = test.shape === "several" ? [...original, later] : original;
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',0,?)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)");
  db.exec("BEGIN");
  rows.forEach((row, i) => { if (!row.id.startsWith("checkpoint:")) { record.run(row.id, scope, row.text, i + 1); receipt.run(row.id); } });
  db.exec("COMMIT");
  const putRows = async (list: readonly { id: string; text: string; version?: number }[], group: number) => {
    const index = await openTestIndex(indexFile());
    for (let at = 0; at < list.length; at += group) await put(index, list.slice(at, at + group).map(r => ({
      ...r, version: r.version ?? 1, scopeId: scope, deleted: false,
    })));
    await closeSealed(index);
  };
  await putRows(original, assembling ? 1_000 : 16);
  if (assembling) {
    expect(segments("lexical"), "fixture: 17 input segments").toBe(17);
    const index = await openTestIndex(indexFile());
    const internal = index as unknown as { db: DatabaseSync; mergeStep: (table: WordTable) => boolean };
    const exec = internal.db.exec.bind(internal.db);
    // Keep the real maintenance merge transaction, with a four-page step to leave it in progress.
    internal.db.exec = sql => exec(sql.replace(/VALUES\('merge',\d+\)/, "VALUES('merge',4)"));
    for (let step = 0; step < 6; step++) {
      expect(internal.mergeStep("lexical")).toBe(true);
      await settleIndex(index);
    }
    await closeSealed(index);
    expect(segments("lexical"), "fixture: maintenance output and unconsumed inputs").toBe(18);
  } else {
    optimize("lexical");
    expect(segments("lexical"), "fixture: one optimized segment").toBe(1);
    if (test.shape === "several") await putRows([later], 1);
  }
  if (test.table) {
    editFixture(raw => raw.exec("DELETE FROM index_meta WHERE key IN ('lexical_rowids','lexical_generation')"));
    const index = await openTestIndex(indexFile());
    for (let step = 0; step < 5_000; step++) {
      if (!(await workerTick(index)).fillMayRun) continue;
      const r = index.fillAgeIndex(db, { maxKeys: 256 });
      if (table === "lexical_age"
        ? r.phase === "fill" && (readIndex(raw => Number(raw.prepare("SELECT count(*) AS n FROM lexical_age").get()!.n))) >= 768
        : Boolean(r.cutover)) break;
    }
    await settleIndex(index);
    await closeSealed(index);
    expect(phaseOf()).toBe(table === "lexical_age" ? "fill" : "retiring");
    editFixture(raw => {
      raw.exec(`INSERT INTO ${table}(${table},rank) VALUES('secure-delete',${test.secureOff ? 0 : 1})`);
      raw.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`);
    });
    db.exec("UPDATE memory_record_keys_build SET ready=0");
    expect(segments(table)).toBe(1);
    expect(readIndex(raw => Number(raw.prepare(`SELECT v FROM ${table}_config WHERE k='secure-delete'`).get()?.v ?? 0))).toBe(test.secureOff ? 0 : 1);
  }
  const terms = (row: { text: string }) => row.text.split(" ");
  let words = pageKeyWords((all ? original : candidates).flatMap(r => test.shape === "large" || all ? terms(r) : terms(r).slice(0, 1)), table);
  const chosen = new Set(words);
  let forget = all ? original.filter(row => row.text !== "❤️") : candidates.filter(row => terms(row).some(w => chosen.has(w)));
  if (test.shape === "large") {
    forget = forget.slice(0, 1);
    expect(forget[0]?.text.length, "owner-valid 700-distinct-word record").toBe(3499);
    expect(new Set(terms(forget[0])).size).toBe(700);
    words = terms(forget[0]);
  }
  expect(words.length, "fixture: a forgotten word is a page key in the selected table").toBeGreaterThan(0);
  expect(rowsHolding(words).some(hit => hit.startsWith(`${table}_idx.`))).toBe(true);
  expect(meta("delete_scrub_owed")).toBeUndefined();
  const fileId = meta("file_id");

  if (rolled) {
    const ids = forget.map(r => r.id);
    await putRows(ids.map(id => ({ id, version: 2, text: test.shape === "rolled" ? "❤️" : "zzrolledcheckpointterm fixture note" })), 16);
    if (test.shape === "rolled") optimize("lexical");
    const countRolled = () => readIndex(raw => Number(raw.prepare(
      "SELECT count(*) AS n FROM entries WHERE version=1 AND id IN (SELECT value FROM json_each(?))",
    ).get(JSON.stringify(ids))!.n));
    expect(countRolled()).toBe(ids.length);
    armScrubTrace(test, scope);
    startScrubHelper();
    await vi.waitFor(() => {
      expect(countRolled(), "the real helper rolled the old versions").toBe(0);
      expect(meta("merge_owed"), "the roll's maintenance merge finished").toBeUndefined();
    }, waitOptions);
    expect(meta("delete_scrub_owed")).toBeUndefined();
    words = pageKeyWords(words);
    expect(words.length, "fixture: rollover left page keys at the Forget").toBeGreaterThan(0);
    expect(segments("lexical")).toBe(test.shape === "rolled" ? 1 : 2);
    forget = [target];
  }
  const forgottenIds = JSON.stringify(forget.map(r => r.id));
  for (const row of forget) await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "record", id: row.id }, ownerMemoryTicket(), ROSTER);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
  let events: Trace[];
  try {
    if (test.page16) indexDebtTestHooks.page = 16384;
    events = await completeScrub(test, scope, rolled);
    if (test.writes) {
      const writes = Math.max(0, ...events.map(event => event.writes ?? 0));
      expect(writes, "gap writes committed through applyBatch").toBeGreaterThanOrEqual(events.filter(event => event.table).length > 1 ? test.writes + 1 : 0);
    }
    if (test.legacy) expect(events.some(event => event.legacy === test.legacy)).toBe(true);
  } finally { delete indexDebtTestHooks.page; }

  expect(readIndex(raw => Number(raw.prepare("SELECT count(*) AS n FROM entries WHERE id IN (SELECT value FROM json_each(?))").get(forgottenIds)!.n)), "Forget reached the index").toBe(0);
  const forgotten = new Set(forget.map(r => r.id));
  const keptIds = [...new Set(rows.map(r => r.id))].filter(id => !forgotten.has(id));
  if (test.shape !== "empty") expect(keptIds.length, "fixture: records the owner did not forget").toBeGreaterThan(0);
  expect(readIndex(raw => raw.prepare("SELECT DISTINCT id FROM entries WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(keptIds)).map(row => String(row.id)).sort()), "every record the owner did not forget survived the scrub").toEqual([...keptIds].sort()); // :KEEP
  expect(meta("file_id"), "erasure kept the same index").toBe(fileId);
  expect(rowsHolding(words)).toEqual([]); // :325
  expect(meta("delete_scrub_owed")).toBeUndefined();
  expect(meta("delete_scrub_completed")).toBeDefined();
  if (test.shape === "large") expect(events.filter(event => event.open)).toHaveLength(1);
  if (test.page16) {
    expect(bgFrames(16384)).toBe(766);
    expect(events.filter(event => event.open).map(event => event.frames)).toEqual(expect.arrayContaining([766]));
    expect(events.filter(event => event.drain)).toEqual([]);
  }
  const filesHolding = (needles: readonly string[]) => holdingApart(["", "-wal", "-shm"].map(suffix => indexFile() + suffix), ...needles);
  await closeSealed(await openTestIndex(indexFile()));
  expect(filesHolding(words)).toEqual([]); // :327
  if (test.page16) for (const event of events.filter(event => event.open)) expect(event.reserve).toBe(236);
  const seedRows = readIndex(raw => {
    const names = raw.prepare("SELECT name FROM sqlite_schema WHERE name IN ('lexical','lexical_age','lexical_retired')").all().map(row => String(row.name));
    return names.flatMap(name => raw.prepare(`SELECT id FROM ${name} WHERE id='' UNION ALL SELECT id FROM ${name} WHERE ${name} MATCH ?`).all(SEED));
  });
  const unownedKeys = readIndex(raw => raw.prepare("SELECT k.id FROM lexical_keys k LEFT JOIN entries e ON e.id=k.id AND e.version=k.version WHERE e.id IS NULL").all());
  expect({ seedRows, seedIdx: rowsHolding([SEED]), seedBytes: filesHolding([SEED]), unownedKeys }).toEqual({ seedRows: [], seedIdx: [], seedBytes: [], unownedKeys: [] }); // :S1
  if (test.truncateMarker && !test.targetOnly) expect(events.flatMap(event => event.owedAfterForget ?? []), "R13: the Forget keeps an existing truncate marker").toEqual(["truncate"]);
}, 600_000);

// R13 (MAIN-RULING :43899 condition 2): a Forget arriving while an earlier generation's scrub is owed at its truncate phase keeps that
// marker; scrubWrite then restarts the merge for the newer target. Kept below the R rows so their receipt lines stay put.
function truncateMarkerRows(): ScrubCase[] {
  return [
    { row: "R13 truncate marker kept", truncateMarker: true },
    { row: "R13 large truncate marker kept", shape: "large", page16: true, truncateMarker: true },
    // R14 (Astra on 7cc364e5e96): a published binary's oversize Forget left delete_scrub_target without delete_scrub_owed.
    { row: "R14 inherited target-only debt", truncateMarker: true, targetOnly: true },
  ];
}
function truncateMarkerHook(): string {
  return `
    const group = p.writeGroup;
    let marked = false;
    p.writeGroup = function (records, reserve) {
      const first = cfg.truncateMarker && !marked && records.some(row => row.deleted && !row.rolled);
      if (!first) return group.call(this, records, reserve);
      // Fixture: a previous Forget's scrub reached its truncate phase and is still owed when this Forget arrives. The marker is
      // written first inside the Forget's own group transaction, so the arming in that same transaction is what is observed.
      const writer = this.writer, write = writer.write;
      const generation = this.scrubGeneration();
      writer.write = function (kind, cost, body) {
        writer.write = write;
        return write.call(this, kind, cost, put => {
          if (cfg.targetOnly) {
            // Pre-upgrade fixture: the Forget commits what the published binary wrote for an oversize Forget, a target and no owed marker.
            const result = body(put);
            this.db.exec("DELETE FROM index_meta WHERE key IN ('delete_scrub_owed','delete_scrub_merge')");
            return result;
          }
          put("delete_scrub_merge", JSON.stringify({ generation, table: "lexical", started: true, v: 4, pre: [], preTable: "lexical" }));
          put("delete_scrub_owed", "truncate");
          return body(put);
        });
      };
      try { return group.call(this, records, reserve); }
      finally {
        writer.write = write;
        if (this.meta("delete_scrub_target") !== undefined) { marked = true; trace({ owedAfterForget: this.meta("delete_scrub_owed") }); }
      }
    };`;
}
