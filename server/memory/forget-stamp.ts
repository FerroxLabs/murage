// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5: the Forget stamp. One word-free row of main.transcript_index_state in messages.db
// (S1), a fresh random value written by every Forget before its first delete. A page stamps each press with the value it last learned and
// sends an automatic retry only while the server still answers that value (C3); the server admits a request carrying ?autoRetry only while
// it still equals the stamp (A1), and a Forget waits for the admitted ones before its own work (A2). Same table and row shape as the Forget
// marks (forgotten-phrases.ts), so 1.0.25 carries and ignores it by name; no table, view or trigger is made here.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { forgetAlarmPairings } from "../phones/alarm-consent.ts";
import { clearStepDetails } from "../step-detail.ts";
import { forgetWritesSettled } from "./forget-one.ts";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { MEMORY_OPEN_HOLD_MESSAGE_DISK, memoryHeldForDisk } from "./open-set-aside.ts";

export const FORGET_STAMP_KEY = "forget_stamp_1026:";
const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";
const RANGE = `name>'${FORGET_STAMP_KEY}' AND name<'${FORGET_STAMP_KEY.slice(0, -1)};'`;
/** A Forget waits this long for the admitted automatic retries (A2), then is refused before anything is deleted. */
export const FORGET_ADMITTED_WAIT_MS = 30_000;

/** S3: memory actions counted from the request handler's first tick until their handler settles. */
let arriving = 0;
/** withForgetStamp runs in progress. */
let inFlight = 0;
/** A1: admitted automatic retries whose handler (or the work it handed on) has not settled. */
let admitted = 0;
const drained = new Set<() => void>();

/** S1: deletes the key range and writes a fresh value, in one write frame (the write lock claimed up front, or a savepoint inside the caller's transaction). Throws when it cannot. */
export function newForgetStamp(db: DatabaseSync): string {
  const value = randomUUID();
  db.exec(STATE_DDL);
  beginWrite(db, "forget_stamp_1026");
  try {
    db.prepare(`DELETE FROM main.transcript_index_state WHERE ${RANGE}`).run();
    db.prepare("INSERT INTO main.transcript_index_state(name,done,cursor,skipped) VALUES(?||json_array(?),1,0,0)").run(FORGET_STAMP_KEY, value);
    endWrite(db, "forget_stamp_1026");
  } catch (error) {
    undoWrite(db, "forget_stamp_1026");
    throw error;
  }
  return value;
}

/** The stored value, as rows give it: a string, or null for none or more than one (a read that throws, throws). */
function storedStamp(db: DatabaseSync): { value: string | null; rows: number } {
  const table = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='transcript_index_state'").get();
  if (!table) return { value: null, rows: 0 };
  const rows = db.prepare(`SELECT json_extract(substr(name,${FORGET_STAMP_KEY.length + 1}),'$[0]') AS v FROM main.transcript_index_state WHERE ${RANGE} LIMIT 2`).all() as Array<{ v: unknown }>;
  return { value: rows.length === 1 && typeof rows[0].v === "string" && rows[0].v ? rows[0].v : null, rows: rows.length };
}

/** Whether a memory action is arriving or a Forget is in flight (D3): the stamp reads null then. */
export const forgetStampHeld = (): boolean => arriving > 0 || inFlight > 0;

/** S2 for the page's GET: null while held or with more than one row; no row -> a fresh one. A read that throws propagates (busy -> 503). */
export function readForgetStampForPage(db: DatabaseSync): string | null {
  if (forgetStampHeld()) return null;
  const stored = storedStamp(db);
  if (stored.rows === 0) return newForgetStamp(db);
  return stored.value;
}

/** S2 for admission: as the page reads it, with a throw read as null (no admission). */
export function forgetStamp(db: () => DatabaseSync): string | null {
  try { return readForgetStampForPage(db()); } catch { return null; }
}

/** S3 door: count one memory action from now until `release` is called (its handler promise settles). */
export function countForgetArriving(): () => void {
  arriving++;
  let done = false;
  return () => { if (!done) { done = true; arriving--; } };
}

/** A1: admit an automatic retry carrying `value` only while it equals the stamp now; the release is called once its work settles. */
export function admitAutoRetry(value: string, db: () => DatabaseSync): (() => void) | null {
  const now = forgetStamp(db);
  if (now === null || now !== value) return null;
  admitted++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    admitted--;
    if (admitted === 0) for (const wake of [...drained]) wake();
  };
}

function admittedDrained(ms: number): Promise<boolean> {
  if (admitted === 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const wake = () => { clearTimeout(timer); drained.delete(wake); resolve(true); };
    const timer = setTimeout(() => { drained.delete(wake); resolve(admitted === 0); }, ms);
    timer.unref?.();
    drained.add(wake);
  });
}

/** S3 writing: every live Forget runs inside this. The new stamp is durable before `run`'s first delete (a throw refuses the Forget with
 *  nothing deleted); then A2 waits for the admitted automatic retries; `announce` gets the value THIS Forget wrote, once, at the end;
 *  null when none could be written: nothing was forgotten, but the details below are gone and an open page must drop its copy too.
 *  1.0.27: refused whole while a full disk holds memory: the open could not finish the lists an older version searched with, so words blanked in
 *  a saved line would stay in them (database.ts recallPurgeInOpen). The next start with room finishes them, and the Forget goes through.
 *  The kept step details go with every Forget, whatever it answers (an answer does not say what was already deleted): before its first
 *  delete, and once more at the end for a step that finished meanwhile. */
export async function withForgetStamp<T>(db: () => DatabaseSync, run: () => Promise<T> | T, announce: (stamp: string | null) => void): Promise<T> {
  inFlight++;
  let stamp: string | null = null;
  try {
    clearStepDetails();
    await forgetWritesSettled();
    try {
      const target = db();
      if (memoryHeldForDisk()) throw Object.assign(new Error(MEMORY_OPEN_HOLD_MESSAGE_DISK), { status: 409, code: "MEMORY_HELD" });
      stamp = newForgetStamp(target);
      forgetAlarmPairings(target);
    }
    catch (error) {
      if ((error as { code?: unknown } | null)?.code === "MEMORY_HELD") throw error;
      throw Object.assign(new Error(`MEMORY_FORGET_NOT_STARTED: ${error instanceof Error ? error.message : String(error)}. Nothing was forgotten.`), { status: 500 });
    }
    if (!await admittedDrained(FORGET_ADMITTED_WAIT_MS)) throw Object.assign(new Error("MEMORY_FORGET_NOT_STARTED: the server is not ready"), { status: 503 });
    return await run();
  } finally {
    clearStepDetails();
    inFlight--;
    try { announce(stamp); } catch { /* the event is a nudge; the GET answers the same value */ }
  }
}

/** The announce sink each process sets once (index.ts: the owner-stream broadcast). */
let announceSink: (stamp: string | null) => void = () => {};
export function setForgetStampAnnounce(sink: (stamp: string | null) => void): void { announceSink = sink; }
export const announceForgetStamp = (stamp: string | null): void => announceSink(stamp);
