// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner's slice size (memory-revocation.ts nextRevocationRows) + this witness = q1026-revokestorm (ledger M03, M02-TRACE :23353
// names the runner slice memory-revocation.ts beginBackground -> COMMIT as the one writer, MAIN-RULING :23537: fewer commits there,
// smallest change); the delete route and the deletion commit are unchanged; M03 40-min rig = q1026-catchupwrites; rulings = MAIN.
// W-SLICEFILL-ROUTE: the booted app, one conversation deleted by the owner's HTTP DELETE /api/bots/:id/tasks/:thread, then the app's own
// revocation runner drains its job. Counted unit: the runner's commits that stepped the job (one COMMIT per slice, memory-revocation.ts
// tick), against the work they did (the slice's own work ms, read where the slice measures it). A step stops at its slice's deadline, so a
// job's work needs about work / budget commits; the old row controller held each slice at 2-4 ms of its 8 and took ~2-3x that.
// Two fixtures (r38, FABLE :23961 H1): SLOW rows (every binding cites the deleted conversation and is revoked, ~0.5 ms a row: a step is cut
// by the deadline) and CHEAP rows (the bindings cite a kept source, read and left: 64 rows fill a fraction of a slice, so the rows must grow).
// Fixture-only changes in the child, in the load hook: the request's inline budget is 0 (as revokestorm-bindpass-route-1026), so the whole
// job is the runner's; the runner's slice is 32 ms (REVOCATION_SLICE_MS, was 8), so START_ROWS (64) and the base band's few rows are a small
// part of a slice on any box (r38 Opus/FABLE :23961: a base RED that does not depend on box speed); each job slice's work ms and budget are
// appended to a file in the data folder once its COMMIT returned.
// r41 THREAD row (:23258 (A) owner-wait High, NEXT r40 1): a heavy phase checks the deadline only between chunks of min(HEAVY_CHUNK=32, rows)
// sources, so a deleted conversation whose sources each carry many version payloads runs every 32-source step past the slice; a job step
// that ran a quarter past its budget halves the rows, so the phase's later steps take fewer sources and end nearer the deadline. That row
// keeps the production 8 ms slice; the slice file also takes the rows the slice was given and the job's phase when it was picked.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory-revocation.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const SUBJECT = "procedure-review";
const FIXTURES = [{ name: "SLOW", bindings: 20_000, cited: 20_000, sources: 0 }, { name: "CHEAP", bindings: 100_000, cited: 1, sources: 0 },
  { name: "THREAD", bindings: 0, cited: 0, sources: 768 }];
/** THREAD: each source's versions and payload bytes (blankSourcePayloads rewrites up to SOURCE_WORK_ROWS of them in the thread step). */
const VERSIONS = 96, PAYLOAD = "w".repeat(2048);
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)] ?? NaN; };
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const open = (readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const read = <T,>(look: (db: DatabaseSync) => T): T => { const db = open(); try { return look(db); } finally { db.close(); } };
const jobs = () => read(db => Number((db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked')").get(REVOCATION_JOB_SUBJECT) as { n: number }).n));
/** Review bindings not revoked that still cite `source` (a revoked binding's evidence is emptied). */
const unrevoked = (source: string) => read(db => Number((db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state<>'revoked' AND instr(intent,?)>0").get(SUBJECT, `"${source}"`) as { n: number }).n));
/** The job slices the runner committed: [work ms, budget ms, rows given, phase at pick] each. */
const slices = () => { const file = join(fixture.info.dataDir, "job-slices"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => { const [ms, budget, rows, phase] = line.split(","); return [Number(ms), Number(budget), Number(rows), String(phase)] as [number, number, number, string]; }) : []; };

posixOnly.each(FIXTURES)("W-SLICEFILL-ROUTE $name rows: a deletion's job through the booted app's DELETE route (q1026-revokestorm M03, M02-TRACE :23353, MAIN-RULING :23537)", ({ name, bindings, cited, sources }) => {
  beforeAll(async () => {
    const commit = "      db.exec(\"COMMIT\");\n      storageFailures = 0; selfResets = 0;\n";
    const inline = "export const INLINE_REVOCATION = { rows: 256, ms: 8 };", slice = "export const REVOCATION_SLICE_MS = 8;";
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path"), { registerHooks } = await import("node:module");
      globalThis.__jobSlice = (ms, budget, rows, row) => { let phase = "?"; try { phase = JSON.parse(String(row.intent)).phases[0]; } catch {} fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, "job-slices"), ms + "," + budget + "," + rows + "," + phase + "\\n"); };
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/server/memory/memory-revocation.ts")) return next(url, context);
        let source = fs.readFileSync(new URL(url), "utf8");
        for (const anchor of [${JSON.stringify(commit)}, ${JSON.stringify(inline)}, ${JSON.stringify(slice)}]) if (source.split(anchor).length !== 2) throw new Error("slicefill fixture anchor moved: " + anchor);
        source = source.replace(${JSON.stringify(commit)}, ${JSON.stringify(commit)} + "      if (row) globalThis.__jobSlice(workMs, budget, rowsPerSlice, row);\\n")
          .replace(${JSON.stringify(inline)}, "export const INLINE_REVOCATION = { rows: 256, ms: 0 };").replace(${JSON.stringify(slice)}, ${JSON.stringify(name === "THREAD" ? slice : "export const REVOCATION_SLICE_MS = 32;")});
        return { format: "module-typescript", shortCircuit: true, source };
      } });
    ` });
    await reconnect();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it(`one conversation deleted by the route: its ${bindings}-binding pass (${cited} citing it) in about work / budget runner commits`, { timeout: 600_000 }, async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: "Fixture slicefill bot", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    const thread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "slicefill" })).task.threadId as string;
    const keptThread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "slicefill kept" })).task.threadId as string;

    // the memory rows the conversation left: one source and `cited` review bindings citing it; the rest cite a source that stays
    await fixture.stop();
    const db = open(false);
    try {
      const fx = new WritetimeFixture(db);
      db.exec("BEGIN IMMEDIATE");
      fx.source("slicefill-source", "s-room", { thread, message: "m-0" });
      fx.source("slicefill-kept", "s-room", { thread: keptThread, message: "m-0" });
      const add = db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,'s-room','system',?,0,'granted',?)");
      const version = db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,?,?,?,0)");
      for (let i = 0; i < sources; i++) {
        fx.source(`slicefill-thread-${i}`, "s-room", { thread, message: `m-${String(i).padStart(5, "0")}`, revision: VERSIONS });
        for (let v = 1; v < VERSIONS; v++) version.run(`slicefill-thread-${i}`, v, `h-${i}-${v}`, JSON.stringify({ text: PAYLOAD }));
      }
      for (let i = 0; i < bindings; i++) add.run(`${SUBJECT}:b-${i}`, SUBJECT, JSON.stringify({ evidence: [{ kind: "source", id: i < cited ? "slicefill-source" : "slicefill-kept", revision: 1 }], proposedText: "suggestion words", status: "pending" }));
      db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
      db.exec("COMMIT");
    } finally { db.close(); }
    await fixture.restart(); await reconnect();

    await api("DELETE", `/api/bots/${bot.id}/tasks/${thread}`);
    await expect.poll(() => jobs(), { timeout: 300_000, interval: 250, message: "the app's runner drained the queue" }).toBe(0);
    const done = slices(), work = done.reduce((sum, [ms]) => sum + ms, 0), budget = Math.max(...done.map(([, b]) => b));
    const seen = { unrevoked: unrevoked("slicefill-source"), kept: unrevoked("slicefill-kept"), commits: done.length, workMs: Math.round(work), budget, perCommitMs: +(work / done.length).toFixed(2), fullSlices: Math.ceil(work / budget) };
    process.stdout.write(`Q26SLICEFILL ${JSON.stringify(seen)}\n`);
    // the privacy invariant: the job ended with every binding citing the deleted conversation revoked
    expect(seen.unrevoked, "every binding citing the deleted conversation revoked").toBe(0);
    expect(seen.kept, "setup: the bindings citing the kept source stay").toBe(bindings - cited);
    if (name === "THREAD") {
      // the conversation's sources lost their words: no version of them keeps its payload
      const kept = read(db => Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id LIKE 'slicefill-thread-%' AND instr(payload,'www')>0").get() as { n: number }).n));
      const steps = done.filter(([, , , phase]) => phase === "thread"), early = steps.slice(0, 3).map(([ms]) => ms), late = steps.slice(Math.floor(steps.length / 2)).map(([ms]) => ms);
      const look = { steps: steps.length, earlyMs: early.map(ms => +ms.toFixed(1)), lateMedianMs: +median(late).toFixed(2), lateRows: median(steps.slice(Math.floor(steps.length / 2)).map(([, , rows]) => rows)), budget, kept };
      process.stdout.write(`Q26SLICEFILL-THREAD ${JSON.stringify(look)}\n`);
      expect(kept, "every version of the deleted conversation's sources blanked").toBe(0);
      expect(steps.length, "setup: the thread phase is many job slices").toBeGreaterThanOrEqual(12);
      expect(median(early), "setup: a 32-source thread step runs a quarter past the slice").toBeGreaterThan(budget * 1.25);
      // the behaviour (:23258 (A)): after steps that ran a quarter past the slice, the phase's later steps take fewer sources, so they end
      // nearer the deadline; rows that only double keep every step at 32 sources (late ~ early)
      expect(median(late), "late thread steps' work ms against the early overrunning ones").toBeLessThanOrEqual(median(early) * 0.5);
      return;
    }
    expect(seen.fullSlices, "setup: the job's work is many slices").toBeGreaterThanOrEqual(40);
    // the behaviour (M03): the runner's commits for this work, at most the full slices it needs plus the few slices a phase change or the
    // rows' first doublings end: a step the deadline cut holds at least one slice of work. The base band holds a slice at 8-16 ms of its 32
    // (~2-4x); halving a cut step (r37) leaves every other slice half full (~1.3x); rows that never grow hold CHEAP at 64 rows (~4-7x)
    expect(seen.commits, "runner commits that stepped the job").toBeLessThanOrEqual(seen.fullSlices + 16);
  });
});
