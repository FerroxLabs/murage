// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MEMW W5 preserves the 7-state, 7-event, 3-page matrix on real WAL files.
// MAIN :25558, 918340aea0 and b15fd9d34f retired grant pacing and counts; a matching checkpoint charge plus acknowledgement still gates the copy.
import { execFileSync, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { closeDatabase } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { ownerFirst } from "../owner-first.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { configureHelperAdmission } from "./helper-admission.ts";
import { bgFrames, INDEX_FRAME_BYTES, indexDebtTestHooks } from "./index-debt-ceiling.ts";
import { IndexDamagedError } from "./index-quarantine.ts";
import { setMemoryMode } from "./repository.ts";
import { buildNativeMeter } from "./testing/native-meter-build.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { MEMW_C_BYTES, openIndexWal, quarantineCounts, walTestHooks, type ChargeTransport, type IndexWalWriter, type OpenVerdict, type WalCharge } from "./index-wal.ts";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), fork: vi.fn() }));

const MiB = 1024 * 1024;
const NAME = "memory-index.db";
const root = mkdtempSync(join(tmpdir(), "index-debt-matrix-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type State = "HU" | "HP-page" | "HO-norow" | "HO-row" | "DM-geo" | "DM-rise-over" | "UK-overC-norow";
type Event = "open" | "refuse-bucket" | "refuse-owner" | "refuse-half" | "refuse-disk" | "ck-err" | "crash";
type Cls = "HU" | "HO" | "DM" | "UK";
const STATES: State[] = ["HU", "HP-page", "HO-norow", "HO-row", "DM-geo", "DM-rise-over", "UK-overC-norow"];
const EVENTS: Event[] = ["open", "refuse-bucket", "refuse-owner", "refuse-half", "refuse-disk", "ck-err", "crash"];
const PAGES = [4096, 16384, 65536] as const;
const pageTag = (p: number) => `${p / 1024}K`;
/** D-R4 1.2: the state a fixture is in at page p. HP-page is the page column's own fixture: HU at 4 KiB, HO at 16 and 64 KiB. */
const classOf = (state: State, p: number): Cls =>
  state === "HU" ? "HU" : state === "HP-page" ? (p === 4096 ? "HU" : "HO") : state.startsWith("HO") ? "HO" : state.startsWith("DM") ? "DM" : "UK";
const CASES = STATES.flatMap(state => EVENTS.flatMap(event => PAGES.map(p => ({ id: `${state}.${event}.${pageTag(p)}`, state, event, p }))));

// ---- fixtures: real files left by a real writer that exited without closing (built once, copied per case) ----
const fx = {} as Record<State, { dir: string; frames: number }>;
/** An import specifier for a child script: Node takes no bare Windows path there, a file URL works on every system. */
const moduleUrl = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href);
function child(script: string, ts = false): void {
  execFileSync(process.execPath, [...ts ? ["--experimental-strip-types"] : [], "--input-type=module", "-e", script], { env: { ...process.env, MURAGE_BG_BOOT: "" }, stdio: "pipe" });
}
/** A no-row index (no MEMW check ever ran: an older build or an unenforced run) whose writer inserted `rows` blobs of `bytes` and exited. */
function noRow(state: State, rows: number, bytes: number): void {
  const dir = join(root, "fx", state), file = join(dir, NAME);
  mkdirSync(dir, { recursive: true });
  child(`
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("PRAGMA page_size=4096; PRAGMA auto_vacuum=NONE; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE w5_rows(n INTEGER, v BLOB)");
    const ins = db.prepare("INSERT INTO w5_rows VALUES (?, randomblob(${bytes}))");
    for (let i = 0; i < ${rows}; i++) ins.run(i);
    process.exit(0);`);
}
/** A row-bearing index written by the real MEMW writer (open rule, open check, wal.write), then `tail` run raw on its connection, then exit. */
function withRow(state: State, reserve: number, inWrite: string, tail: string): void {
  const dir = join(root, "fx", state), file = join(dir, NAME);
  mkdirSync(dir, { recursive: true });
  child(`
    import { openIndexWal } from ${moduleUrl("server/memory/index-wal.ts")};
    const o = openIndexWal(${JSON.stringify(file)}, { charge: async () => true });
    const v = await o.wal.openCheck();
    if (v.state !== "writable") throw new Error("fixture open " + JSON.stringify(v));
    const db = o.writable;
    o.wal.write("open", ${reserve}, () => { ${inWrite} });
    ${tail}
    process.exit(0);`, true);
}
const framesOf = (state: State) => {
  const lw = statSync(join(root, "fx", state, `${NAME}-wal`)).size, frames = (lw - 32) / INDEX_FRAME_BYTES;
  expect(Number.isInteger(frames), `${state}: the log ends on a frame`).toBe(true);
  return frames;
};

beforeAll(() => {
  const binary = buildNativeMeter(root);
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; forgetExclusionAddon(); resetIoMeterForTest();
  noRow("HU", 40, 3000);
  noRow("HP-page", 4, MiB);
  noRow("HO-norow", 20, MiB);
  withRow("HO-row", 24 * MiB, `db.exec("CREATE TABLE w5_rows(n INTEGER, v BLOB)"); const ins = db.prepare("INSERT INTO w5_rows VALUES (?, randomblob(1048576))"); for (let i = 0; i < 20; i++) ins.run(i);`, "");
  noRow("DM-geo", 14, MiB);
  // MAIN-RULING 2026-12-16 (q1026-mergeover): a rise over the row's reserve under the hard line is no damage; the tail goes past C (30 MiB).
  withRow("DM-rise-over", 8 * INDEX_FRAME_BYTES, "", `db.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE legacy_tail(v); INSERT INTO legacy_tail VALUES(zeroblob(31457280))");`);
  noRow("UK-overC-norow", 30, MiB);
  for (const state of STATES) fx[state] = { dir: join(root, "fx", state), frames: framesOf(state) };
  // the fixtures are the states they are named for, by the one formula (D-R4 1.1)
  expect(fx.HU.frames, "HU: under a background ticket at every page").toBeLessThanOrEqual(bgFrames(65536));
  expect(fx["HP-page"].frames, "HP-page: HU at 4 KiB").toBeLessThanOrEqual(bgFrames(4096));
  expect(fx["HP-page"].frames, "HP-page: HO at 16 KiB").toBeGreaterThan(bgFrames(16384));
  for (const s of ["HO-norow", "HO-row", "DM-geo", "DM-rise-over"] as const) expect(fx[s].frames, `${s}: over a background ticket at every page`).toBeGreaterThan(bgFrames(4096));
  expect(statSync(join(fx["UK-overC-norow"].dir, `${NAME}-wal`)).size, "UK: the no-row log is over C").toBeGreaterThan(MEMW_C_BYTES);
  expect(statSync(join(fx["DM-rise-over"].dir, `${NAME}-wal`)).size, "DM-rise-over: the row's log is past the hard line").toBeGreaterThan(MEMW_C_BYTES);
}, 120_000);

// ---- per case: the controller charge and checked open ----
let serial = 0;
const opened: IndexWalWriter[] = [];
let controller: MemoryWorkerController | undefined;
afterEach(async () => {
  await controller?.stop();
  controller = undefined;
  vi.mocked(fork).mockReset();
  for (const wal of opened.splice(0)) { try { wal.closeForQuarantine(); } catch { /* closed */ } }
  configureHelperAdmission(undefined);
  for (const key of Object.keys(walTestHooks)) delete (walTestHooks as Record<string, unknown>)[key];
  delete indexDebtTestHooks.page;
  for (const name of readdirSync(root)) if (name.startsWith("case-")) removeTempDirSync(join(root, name));
});
afterAll(() => {
  closeDatabase();
  if (prior === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = prior;
  forgetExclusionAddon(); resetIoMeterForTest(); removeTempDirSync(root);
});
function caseCopy(from: string): string {
  const dir = join(root, `case-${++serial}`);
  cpSync(from, dir, { recursive: true });
  return join(dir, NAME);
}
function controllerCharge(allow: () => boolean, observed: Array<{ charge: WalCharge; granted: boolean }>): ChargeTransport {
  const helper = Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn((_message: Record<string, unknown>) => true),
    kill() { helper.emit("exit", 0); return true; },
    disconnect() { helper.emit("exit", 0); },
  });
  return async charge => {
    if (!controller) {
      setMemoryMode("active");
      vi.mocked(fork).mockReturnValue(helper as unknown as ReturnType<typeof fork>);
      controller = new MemoryWorkerController();
      controller.start();
      controller.warmForIntent();
      expect(fork).toHaveBeenCalledTimes(1);
    }
    const before = helper.send.mock.calls.length;
    const { helperRunId, fileId, attempt } = charge;
    helper.emit("message", { type: "charge", ...charge, bytes: allow() ? charge.bytes : -1 });
    const reply = helper.send.mock.calls.slice(before).map(([message]) => message).find(message => message.type === "charge-ack");
    expect(reply).toEqual({ type: "charge-ack", helperRunId, fileId, attempt, granted: expect.any(Boolean) });
    const granted = reply?.granted === true;
    observed.push({ charge, granted });
    return granted;
  };
}

function open(file: string, charge: ChargeTransport) {
  walTestHooks.exit = (code: number) => { throw new Error(`exit ${code}`); };
  const o = openIndexWal(file, { charge });
  const wal = o.wal as IndexWalWriter;
  opened.push(wal);
  return { o, wal };
}

/** Kill a real independent writer on its first charged checkpoint or after committing the stop marker. */
function crashAtOpen(file: string, page: number, state: Cls) {
  const script = `
    import { writeSync } from "node:fs";
    import { openIndexWal, walTestHooks } from ${moduleUrl("server/memory/index-wal.ts")};
    import { indexDebtTestHooks } from ${moduleUrl("server/memory/index-debt-ceiling.ts")};
    import { configureHelperAdmission } from ${moduleUrl("server/memory/helper-admission.ts")};
    indexDebtTestHooks.page = ${page};
    configureHelperAdmission({ request() { throw new Error("unexpected legacy grant"); }, settle() {} });
    const file = ${JSON.stringify(file)};
    const crash = () => { writeSync(1, "crash point reached"); process.kill(process.pid, "SIGKILL"); };
    if (${state === "UK"}) walTestHooks.point = name => { if (name === "after-walstop") crash(); };
    const { wal } = openIndexWal(file, { charge: async () => { crash(); return false; } });
    if (${state === "DM"}) crash();
    await wal.openCheck();`;
  let died: { signal: unknown; status: unknown; stdout: unknown } | undefined;
  try { child(script, true); } catch (error) { died = error as typeof died; }
  expect(String(died?.stdout), "the writer died at its crash point, not before it").toBe("crash point reached");
  // Windows has no signals: a process that ends itself this way is terminated on the spot with exit code 1.
  expect({ signal: died?.signal, status: died?.status }).toEqual(process.platform === "win32" ? { signal: null, status: 1 } : { signal: "SIGKILL", status: null });
}

/** The open check until it settles (a refused or first ask is answered on a later try; at most `tries`). A stop thrown is a stopped verdict. */
async function settle(wal: IndexWalWriter, tries = 5): Promise<OpenVerdict> {
  let v: OpenVerdict = { state: "unresolved", reason: "not_run" };
  for (let i = 0; i < tries; i++) {
    try { v = await wal.openCheck(); } catch (error) { return { state: "stopped", reason: String((error as Error).message), fileId: null, seq: null }; }
    if (v.state !== "unresolved") return v;
    await sleep(5);
  }
  return v;
}
/** Make the first checked row on the new file and read its durable quarantine cause. */
function firstRowQ(o: { writable: { prepare(sql: string): { get(): Record<string, unknown> | undefined } } }, wal: IndexWalWriter): unknown {
  wal.write("open", 4 * INDEX_FRAME_BYTES, () => {});
  const text = o.writable.prepare("SELECT value FROM index_meta WHERE key='wal_check'").get()?.value;
  return JSON.parse(String(text)).q;
}
const asideCount = (file: string) => readdirSync(dirname(file)).filter(name => /\.corrupt-\d+$/.test(name)).length;
const owed = (wal: IndexWalWriter) => { const m = wal.walMark(); return m ? m.mxFrame - m.nBackfill : -1; };
type Door = Exclude<Event, "open" | "ck-err" | "crash">;
/** The legacy door state remains held while the ordinary charge runs. */
function closeDoor(door: Door): () => void {
  if (door === "refuse-owner") return ownerFirst.beginOwnerTurn();
  if (door === "refuse-bucket") {
    ioBudget.chargeBackgroundBucket(8 * MiB);
    return () => ioBudget.resetAdmissionForFixture();
  }
  if (door === "refuse-half") { ioBudget.setWalBacklog(() => 300 * MiB); return () => ioBudget.setWalBacklog(null); }
  ioBudget.setIndexDebtDisk(() => ({ refusing: true, free: null }));
  return () => ioBudget.setIndexDebtDisk(null);
}

describe.each(STATES)("W5 matrix %s", state => {
  it.each(CASES.filter(c => c.state === state))("$id", async ({ id, event, p }) => {
    indexDebtTestHooks.page = p;
    // The real helper enables the WAL classifier; an obsolete grant request is a fixture failure.
    configureHelperAdmission({ request() { throw new Error("unexpected legacy grant"); }, settle() {} });
    const k = classOf(state, p), F = fx[state].frames;
    const healthy = k === "HU" || k === "HO";
    const observed: Array<{ charge: WalCharge; granted: boolean }> = [];
    let approved = true;
    const charge = controllerCharge(() => approved, observed);
    let file = caseCopy(fx[state].dir);
    // every checkpoint statement records how many sets were aside when it ran (DM: none before the rename); ck-err loses one result
    const ckAside: number[] = [];
    let ckErr = event === "ck-err";
    walTestHooks.checkpoint = (db, mode) => {
      ckAside.push(asideCount(file));
      const r = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as { busy: number; log: number; checkpointed: number };
      if (ckErr) { ckErr = false; throw new Error("ck-err fixture: the copy ran, its result was lost"); }
      return r;
    };
    let geoDamaged = state === "DM-geo";
    walTestHooks.geometry = (_db, rebuilt) => { if (geoDamaged && !rebuilt) throw new IndexDamagedError("geometry:fixture"); };
    const q0 = { ...quarantineCounts };
    const cause = state === "DM-geo" ? "geometry" : "open_rise";

    let { o, wal } = open(file, charge);
    const quarantines = k === "DM" ? 1 : 0;
    const expectQ = event === "crash" ? "unrecorded" : cause;
    expect(o.rebuilt, `${id}: set aside and rebuilt only when DM`).toBe(k === "DM");
    expect(asideCount(file), `${id}: quarantine only in DM`).toBe(quarantines);
    if (healthy) expect(owed(wal), `${id}: F = the log's frames`).toBe(F);

    if (event === "crash") {
      file = caseCopy(dirname(file));
      crashAtOpen(file, p, k);
      geoDamaged = false;
      ({ o, wal } = open(file, charge));
      expect(o.rebuilt, `${id}: never a second quarantine`).toBe(false);
      expect(asideCount(file), `${id}: the set aside before the crash is still the only one`).toBe(quarantines);
      if (healthy) expect(owed(wal), `${id}: F re-measured, nothing was copied`).toBe(F);
    }
    const release = event.startsWith("refuse-") ? closeDoor(event as Door) : undefined;
    let verdict: OpenVerdict;
    try {
      if (release && healthy) {
        approved = false;
        expect((await wal.openCheck()).state, `${id}: an unacknowledged charge keeps the open check owed`).toBe("unresolved");
        expect(ckAside, `${id}: no checkpoint before acknowledgement`).toEqual([]);
        expect(owed(wal), `${id}: an unacknowledged charge leaves the file un-copied`).toBe(F);
        expect(asideCount(file), `${id}: an unacknowledged charge never sets the file aside`).toBe(0);
        expect(existsSync(file)).toBe(true);
        approved = true;
      }
      verdict = await settle(wal);
    } finally { release?.(); }

    expect(verdict.state, `${id}: final open check`).toBe(k === "UK" ? "stopped" : "writable");
    expect(asideCount(file), `${id}: quarantine yes/no`).toBe(quarantines);
    if (healthy) {
      expect(observed[0], `${id}: opening copy is charged in index bytes`).toEqual({
        charge: expect.objectContaining({ bytes: F * wal.pageSize, attempt: 1 }), granted: !release,
      });
      if (release) expect(observed[1]).toEqual({ charge: expect.objectContaining({ bytes: F * wal.pageSize, attempt: 2 }), granted: true });
      const mark = wal.walMark();
      expect(mark && mark.mxFrame > 0 && mark.nBackfill === mark.mxFrame, `${id}: every frame was copied`).toBe(true);
    }
    if (k === "DM") {
      expect(ckAside.every(n => n === 1), `${id}: no checkpoint statement before the rename`).toBe(true);
      const q0n = quarantineCounts[cause] - q0[cause];
      expect(q0n, `${id}: one quarantine counted by its cause`).toBe(1);
      expect(firstRowQ(o, wal), `${id}: the fresh file's first wal_check row carries the cause`).toBe(expectQ);
    }
    if (k === "UK") {
      expect(ckAside.length, `${id}: no copy in UK`).toBe(0);
      expect(observed, `${id}: no copy charge in UK`).toEqual([]);
      expect(existsSync(file + "-walstop"), `${id}: UK stopped in place`).toBe(true);
    }
    if (k !== "DM") expect(Object.values(quarantineCounts).reduce((x, y) => x + y, 0) - Object.values(q0).reduce((x, y) => x + y, 0), `${id}: no quarantine outside DM`).toBe(0);
  }, 60_000);
});

it("the matrix is the whole cross product: 7 states x 7 events x 3 pages", () => {
  expect(CASES.length).toBe(147);
  expect(new Set(CASES.map(c => c.id)).size).toBe(147);
});
