// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the learning purge's lineage page (evolution-forgetting.ts purgeLearningStep, lesson-lineage.ts cascadeLineageForget) + this
// witness = q1026-revokestorm (ledger M23 + M03 learning phase, MAIN-RULING :23564 (3)/(4), ASTRA :23320); Undo/Keep/edit (lessons.ts) are
// unchanged and only driven here; rulings = MAIN.
// W-LESSONFAN: a conversation is deleted (message-db.ts deleteThread, the function the owner's delete route runs: the booted route row is
// revokestorm-lessonwords-route-1026.test.ts) while a lesson learned from it has N shared copies (one in ten undone BEFORE the Forget, one in
// ten a waiting suggestion); the app's revocation runner (wakeMemoryRevocation -> tick -> stepJobRow -> learningStep -> purgeLearningStep)
// drains the job. Counted unit: copies erased by one learning step (the copy UPDATEs between two reads of the lessons rowid window, one
// read a step), N=10 and N=1000, a restart, an owner Undo and an owner edit between two pages.
// INVARIANT: when the queue empties no row of the forgotten lesson or its copies holds words, in any state or version, while a kept
// lesson's copies are untouched; and no runner step erases more than one page (STEP_CHUNK) of copies.
import { mkdirSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { resetPendingRevocationsForTests } from "../health/pending-revocations.ts";
import { ioBudget } from "../io-budget.ts";
import * as messages from "../message-db.ts";
import { changeLearningEvent } from "./learning-history.ts";
import { editLesson } from "./lessons.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, STEP_CHUNK, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { resetRevokeWriteBudget, setRevokeBudgetClock } from "./revoke-budget.ts";
import { markerWorkPending } from "./revoke-marker.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const INLINE_MS0 = INLINE_REVOCATION.ms, KEPT_COPIES = 5;
// runaway caps only (fake seconds), never a pass condition
const MAX_TICKS = 6_000, STALL = 240, TICK = 500;
let db: DatabaseSync, steps: number[] = [];
const jobRows = () => db.prepare("SELECT id FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked')").all(REVOCATION_JOB_SUBJECT);
const loopTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); resetPendingRevocationsForTests(); });
afterEach(() => {
  stopMemoryRevocation(); vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock();
  INLINE_REVOCATION.ms = INLINE_MS0; resetRevokeWriteBudget(); steps = [];
  closeDatabase(); removeTempDirSync(DATA_DIR);
});

/** The app's database() with the counter on it: each read of the lessons rowid window opens a step, each copy erased counts in it. */
function open(): void {
  db = database();
  const prepare = db.prepare.bind(db);
  (db as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = prepare(sql);
    const wrap = (method: "all" | "run", count: () => void) => { const f = (statement as any)[method].bind(statement); (statement as any)[method] = (...args: never[]) => { count(); return f(...args); }; };
    if (/FROM memory_lessons WHERE rowid>\? AND rowid<=\?/.test(sql)) wrap("all", () => steps.push(0));
    if (sql.startsWith("UPDATE memory_lessons SET state=CASE WHEN state='active' THEN 'unsupported' ELSE 'stale' END,kind='note'") || sql.startsWith("UPDATE memory_lessons SET state='stale',kind='note'")) wrap("run", () => { if (steps.length) steps[steps.length - 1]!++; });
    return statement;
  };
}
/** A conversation with one source; a lesson learned from it (active, with its learning event) with `copies` shared copies (one in ten
 * undone before the Forget, one in ten a waiting suggestion), and a kept lesson from another conversation with KEPT_COPIES copies. */
function store(copies: number, lessons = 1): void {
  open();
  const fx = new WritetimeFixture(db);
  const add = db.prepare("INSERT INTO memory_lessons(id,version,parent_id,bot_id,scope,recipients,kind,text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at,spec,where_,thread_id,source_message_id,target_message_id) VALUES(?,1,?,?,'bot',NULL,'note','lesson words','suggested',?,?,0,?,0,0,NULL,NULL,NULL,NULL,NULL)");
  db.exec("BEGIN IMMEDIATE");
  fx.source("lessonfan-source", "s-room", { thread: "lessonfan-thread", message: "m-0" });
  fx.source("lessonfan-kept-source", "s-room", { thread: "lessonfan-kept-thread", message: "m-kept" });
  for (let l = 0; l < lessons; l++) add.run(l ? `lesson-forgotten-${l}` : "lesson-forgotten", null, "bot-0", "active", JSON.stringify([{ sourceId: "lessonfan-source" }]), l ? null : "lessonfan-event");
  db.prepare("INSERT INTO memory_learning_events(id,bot_id,scope_id,kind,detail,created_at) VALUES('lessonfan-event','bot-0','s-room','lesson-learned',?,0)").run(JSON.stringify({ lessonId: "lesson-forgotten" }));
  add.run("lesson-kept", null, "bot-0", "active", JSON.stringify([{ sourceId: "lessonfan-kept-source" }]), null);
  for (let l = 0; l < lessons; l++) for (let i = 0; i < copies; i++) add.run(`copy-${l}-${i}`, l ? `lesson-forgotten-${l}` : "lesson-forgotten", `bot-${i + 1}`, i % 10 === 9 ? "suggested" : i % 10 === 4 ? "undone" : "active", null, null);
  for (let i = 0; i < KEPT_COPIES; i++) add.run(`kept-copy-${i}`, "lesson-kept", `bot-${i + 1}`, i === 0 ? "undone" : "active", null, null);
  db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
  db.exec("COMMIT");
  INLINE_REVOCATION.ms = 0;
}
function startRunner(): void {
  vi.spyOn(ioBudget, "admissionIdle").mockImplementation(() => true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  wakeMemoryRevocation(() => database(), { busy: () => false, pauseMs: TICK });
}
async function tick(until: () => boolean = () => false): Promise<void> {
  let last = "", same = 0;
  for (let i = 0; i < MAX_TICKS && same < STALL && (jobRows().length > 0 || markerWorkPending(db)) && !until(); i++) {
    await loopTurn(); await vi.advanceTimersByTimeAsync(TICK); await loopTurn();
    const now = JSON.stringify([jobRows(), steps.length, steps.at(-1)]); same = now === last ? same + 1 : 0; last = now;
  }
}
const states = () => {
  const rows = db.prepare("SELECT id,version,state,text,spec,where_,evidence FROM memory_lessons ORDER BY id,version").all() as Array<{ id: string; version: number; state: string; text: string; spec: unknown; where_: unknown; evidence: unknown }>;
  const words = (row: typeof rows[number]) => row.text !== "" || row.spec !== null || row.where_ !== null || row.evidence !== null;
  const of = (prefix: string) => rows.filter(row => row.id.startsWith(prefix));
  return {
    lessonWithWords: of("lesson-forgotten").filter(words).length,
    copiesWithWords: of("copy-").filter(words).length,
    keptChanged: [...of("lesson-kept"), ...of("kept-copy-")].filter(row => row.text !== "lesson words" || row.state === "stale" || row.state === "unsupported").length,
  };
};
type Row = { copies: number; lessons?: number; between?: "restart" | "undo" | "edit" };
const ROWS: Array<[string, Row]> = [
  ["N=10: one step erases them all, undone copies too", { copies: 10 }],
  ["N=1000: one page of copies a step, all erased, the lesson last", { copies: 1000 }],
  // the runner stops once a page of copies is erased and the app reopens: the lesson (evidence still in place) is read again
  ["N=1000 restart between two pages", { copies: 1000, between: "restart" }],
  // the owner's Undo on the lesson between two pages undoes it and its live copies (lessons.ts -> cascadeLineageUndo): words still go
  ["N=1000 owner Undo between two pages", { copies: 1000, between: "undo" }],
  // the owner's edit between two pages adds version 2 past the step's rowid end: it rests on the same evidence and loses its words too
  ["N=1000 owner edit between two pages", { copies: 1000, between: "edit" }],
  // 50 forgotten lessons with 40 copies each inside one rowid window: the step's one page of copies is shared, not one page per lesson
  ["50 lessons x 40 copies in one window: one page a step in all", { copies: 40, lessons: 50 }],
];

it.each(ROWS)("W-LESSONFAN %s", async (label, row) => {
  let between = -1, acted = "";
  store(row.copies, row.lessons);
  messages.deleteThread("lessonfan-thread");
  expect({ jobs: jobRows().length > 0, ...states() }, "setup: the deletion queued its job, the lesson and its copies still hold their words").toEqual({ jobs: true, lessonWithWords: row.lessons ?? 1, copiesWithWords: row.copies * (row.lessons ?? 1), keptChanged: 0 });
  startRunner();
  if (row.between) {
    await tick(() => steps.some(n => n > 0));
    between = states().copiesWithWords;
    if (row.between === "restart") { stopMemoryRevocation(); closeDatabase(); open(); startRunner(); }
    else {
      try {
        if (row.between === "undo") changeLearningEvent(db, "lessonfan-event", "undo");
        else editLesson(db, { botId: "bot-0", lessonId: "lesson-forgotten", text: "edited lesson words" });
        acted = "ok";
      } catch (error) { acted = String((error as Error).message); }
    }
  }
  await tick();
  process.stdout.write(`Q26LESSONFAN ${label.slice(0, 12)} steps=${JSON.stringify(steps.filter(n => n > 0))} jobs=${jobRows().length} between=${between} acted=${acted}\n`);
  // the privacy invariant (:23564 (1)): the queue emptied with no row of the lesson or its copies holding words, kept ones untouched
  expect({ jobs: jobRows().length, ...states() }, "queue empty, the forgotten lesson (every version) and every copy hold no words, kept ones untouched").toEqual({ jobs: 0, lessonWithWords: 0, copiesWithWords: 0, keptChanged: 0 });
  // the behaviour (ASTRA :23320): no runner step erases more than one page of copies
  expect(Math.max(0, ...steps), "copies erased by one learning step").toBeLessThanOrEqual(STEP_CHUNK);
  if (row.between) expect({ between: between > 0, acted: row.between === "restart" ? "ok" : acted }, "setup: the action fell between two pages of copies (copies still holding words then) and the owner's action ran").toEqual({ between: true, acted: "ok" });
}, 600_000);
