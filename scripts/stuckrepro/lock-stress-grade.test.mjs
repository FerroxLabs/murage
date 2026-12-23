// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: lock-stress grader = q1025-dbgate; probe.ts (the records graded here) = q1025-lockrepro; rulings = MAIN.
// MAIN-RULING q1025-dbgate (b): restart-only stuck = RED. MAIN-RULING :14889: a stuck row that one Stop frees goes to 1.0.26 (q1026-oneowner)
// and does not gate 1.0.25. The grader is driven as lock-stress.sh drives it: `node lock-stress-grade.mjs <row> <row.jsonl>`, exit code + line.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const GRADER = path.join(path.dirname(fileURLToPath(import.meta.url)), "lock-stress-grade.mjs");
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** One probe.ts row: boot, control, one record per try, the summary (field names as probe.ts writes them). */
function grade(row, tries, stuck) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsg-"));
  dirs.push(dir);
  const lines = [{ boot: true, scenario: row }, { control: { status: 202, ran: true } },
    ...tries.map(t => ({ scenario: row, lockMs: 4000, i: 0, stuck: stuck.includes(`4000/${t.i ?? 0}`), ...t })),
    { summary: { scenario: row, locks: [4000], tries: tries.length, stuck, crashes: 0, dropped: [] } }];
  const file = path.join(dir, `${row}.jsonl`);
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  const r = spawnSync(process.execPath, [GRADER, row, file], { encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim() };
}

describe("lock-stress grader: restart-only stuck is RED, a room one Stop frees is not (MAIN-RULING :14853 (b), :14889)", () => {
  it("LSG-1 a room stuck after the lock whose Stop frees it (the next send runs) grades GREEN and names the key", () => {
    const g = grade("room", [{ laterRoomRan: false, roomStop: { status: 200 }, roomSendAfterStop: 202, roomRanAfterStop: true }], ["4000/0"]);
    expect(g).toEqual({ code: 0, out: "GREEN room tries=1 stop-frees=4000/0" });
  });
  it("LSG-2 a room a Stop does not free (restart-only) stays RED", () => {
    const g = grade("room", [{ laterRoomRan: false, roomStop: { status: 200 }, roomSendAfterStop: 202, roomRanAfterStop: false }], ["4000/0"]);
    expect(g).toEqual({ code: 1, out: "RED room tries=1 stuck 4000/0 (needs a restart)" });
  });
  it("LSG-3 a stuck room with no Stop answer recorded stays RED (fail closed)", () => {
    const g = grade("room", [{ laterRoomRan: false }], ["4000/0"]);
    expect(g).toEqual({ code: 1, out: "RED room tries=1 stuck 4000/0 (needs a restart)" });
  });
  it("LSG-4 a stuck bot row stays RED: probe.ts counts a bot stuck only when a Stop did not free it", () => {
    const g = grade("stop", [{ newMessage: { ran: false }, laterStopFrees: false, newMessageAfterStop: { ran: false }, roomRanAfterStop: true }], ["4000/0"]);
    expect(g).toEqual({ code: 1, out: "RED stop tries=1 stuck 4000/0 (needs a restart)" });
  });
  it("LSG-5 a room whose Stop freed it but whose server crashed stays RED", () => {
    const g = grade("room", [{ laterRoomRan: false, roomRanAfterStop: true, serverCrashed: { exitCode: 1 } }], ["4000/0"]);
    expect(g.code).toBe(1);
    expect(g.out).toBe("RED room tries=1 crash 4000/0 stop-frees=4000/0");
  });
  it("LSG-6 markdisp requires proof that markDispatched hit the lock", () => {
    expect(grade("markdisp", [], [])).toEqual({ code: 1, out: "RED markdisp tries=0 incomplete dispatch lock tries" });
    expect(grade("markdisp", [{}], [])).toEqual({ code: 1, out: "RED markdisp tries=1 dispatch did not hit the writer lock 4000/0" });
    expect(grade("markdisp", [{ markDispatchedUnderLock: true }], [])).toEqual({ code: 0, out: "GREEN markdisp tries=1" });
  });
});
