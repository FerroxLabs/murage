// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 q1024-sweep1 (Astra 7412 High on fix/1023-sqlite-fix 239809febe, server/project-goals.ts:66; owner: q1024-sweep1). Invariant: a write that drops
// the owner's typed words from a project goal (an edit of its title, description or criteria, a removed criterion) runs at secure_delete=ON on the
// connection (server/secure-delete.ts); since 1.0.26 the whole connection runs ON (MAIN-RULING n4:25283), so a state move does too. Each row enters through the production route
// (handleProjectRoute PATCH /api/groups/g/project/goals/:id, project-routes.ts "goal-patch") and reads PRAGMA secure_delete at the UPDATE.
// 1.0.26 (MAIN-RULING :31925, :32336): goal edits and goal actions are retired on the route: 409 "Boards were replaced by threads in this
// version" with the stored bytes unchanged. The secure_delete promise stays on the writers that still exist: patchProjectGoal and
// startProjectGoal are called directly (no route or engine reaches them any more: grep proof in NO-WRITER below), and the one criteria
// writer that still drops words, unmarkCriteriaForCard, keeps its own witness (project-card-unmark-secure-delete-1024 REOPEN).
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { channelToProjectRows } from "./project-settings.ts";
import { initializeProjectTables } from "./project-tables.ts";
import { handleProjectRoute } from "./project-routes.ts";
import { createProjectGoal, patchProjectGoal, startProjectGoal } from "./project-goals.ts";
import { probeSecureDelete } from "./testing/secure-delete-probe.ts";

const REFUSED = { status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } };
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA secure_delete=ON"); // as database.ts sets the server connection since 1.0.26 (MAIN-RULING n4:25283)
  initializeProjectTables(db);
  channelToProjectRows(db, { groupId: "g", bulletin: "Rules", leadBotId: "lead", now: 1 });
  const group = { id: "g", memberIds: ["lead", "worker"], threadId: "room", dm: false };
  const call = (method: string, tail: string, body: unknown = {}) => handleProjectRoute(db, { origin: "desktop", method, path: `/api/groups/g/${tail}`, query: new URLSearchParams(), body, group, now: 100, flags: { projectsGoals: true } } as never)!;
  expect(call("POST", "project/goals", { title: "ZQX owner goal title", criteria: ["ZQX first criterion"] }), "1.0.26 makes no goal").toEqual(REFUSED);
  // the old goal, from its own writer as 1.0.25 left it
  const made = createProjectGoal(db, { groupId: "g", title: "ZQX owner goal title", description: "ZQX owner goal description ".repeat(40), criteria: ["ZQX first criterion", "ZQX second criterion"], now: 50 });
  if (!made.ok) throw new Error(`setup failed: ${made.reason}`);
  return { db, call, goal: made.goal };
}
const mode = (db: DatabaseSync) => Number((db.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete);
const stored = (db: DatabaseSync, id: string) => ({ ...(db.prepare("SELECT title, description, criteria, state, revision FROM project_goals WHERE id=?").get(id) as object) });

it("EDIT-TEXT: the owner's title and description edit is refused with the goal's bytes unchanged; the writer still runs at secure_delete ON", () => {
  const { db, call, goal } = fixture();
  expect(mode(db), "the connection runs ON (MAIN-RULING n4:25283)").toBe(1);
  const before = stored(db, goal.id);
  expect(call("PATCH", `project/goals/${goal.id}`, { expectedRevision: goal.revision, title: "Renamed", description: "short" })).toEqual(REFUSED);
  expect(stored(db, goal.id)).toEqual(before);
  const probe = probeSecureDelete(db, "project_goals", { update: "description" });
  let res;
  try { res = patchProjectGoal(db, { goalId: goal.id, expectedRevision: goal.revision, title: "Renamed", description: "short", now: 100 }); } finally { probe.stop(); }
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(db.prepare("SELECT description FROM project_goals WHERE id=?").get(goal.id)).toEqual({ description: "short" });
  expect(probe.modes.length, "the edit reached its UPDATE").toBeGreaterThan(0);
  expect(probe.modes, "the edit ran at secure_delete ON (1), not FAST (2)").toEqual(probe.modes.map(() => 1));
  expect(mode(db), "the connection is still ON afterwards (MAIN-RULING n4:25283)").toBe(1);
  db.close();
});

it("EDIT-CRITERIA: removing a criterion is refused with the goal's bytes unchanged; the writer still runs at secure_delete ON", () => {
  const { db, call, goal } = fixture();
  const criteria = (JSON.parse(String((db.prepare("SELECT criteria FROM project_goals WHERE id=?").get(goal.id) as { criteria: string }).criteria)) as Array<{ id: string; text: string }>);
  const before = stored(db, goal.id);
  expect(call("PATCH", `project/goals/${goal.id}`, { expectedRevision: goal.revision, criteria: [{ id: criteria[0]!.id, text: criteria[0]!.text }] })).toEqual(REFUSED);
  expect(stored(db, goal.id)).toEqual(before);
  const probe = probeSecureDelete(db, "project_goals", { update: "criteria" });
  let res;
  try { res = patchProjectGoal(db, { goalId: goal.id, expectedRevision: goal.revision, criteria: [{ id: criteria[0]!.id, text: criteria[0]!.text }], now: 100 }); } finally { probe.stop(); }
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(JSON.parse(String((db.prepare("SELECT criteria FROM project_goals WHERE id=?").get(goal.id) as { criteria: string }).criteria))).toHaveLength(1);
  expect(probe.modes.length, "the edit reached its UPDATE").toBeGreaterThan(0);
  expect(probe.modes, "the criterion removal ran at secure_delete ON (1), not FAST (2)").toEqual(probe.modes.map(() => 1));
  db.close();
});

it("STATE-ONLY: a goal Start is refused with the goal unchanged; a state move still runs at the connection's ON", () => {
  const { db, call, goal } = fixture();
  const before = stored(db, goal.id);
  expect(call("PATCH", `project/goals/${goal.id}`, { expectedRevision: goal.revision, action: "start" })).toEqual(REFUSED);
  expect(stored(db, goal.id)).toEqual(before);
  const probe = probeSecureDelete(db, "project_goals", { update: "state" });
  let res;
  try { res = startProjectGoal(db, { goalId: goal.id, now: 100, tz: "UTC", flags: { projectsGoals: true } as never }); } finally { probe.stop(); }
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(probe.modes.length, "the start reached its UPDATE").toBeGreaterThan(0);
  expect(probe.modes, "a state move runs at the connection's ON too (MAIN-RULING n4:25283)").toEqual(probe.modes.map(() => 1));
  db.close();
});

it("NO-WRITER: no production file outside project-goals.ts calls patchProjectGoal or startProjectGoal, so no path rewrites goal text or starts a goal", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const callers = (readdirSync(here, { recursive: true }) as string[])
    .filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.split(/[\\/]/).includes("testing") && name !== "project-goals.ts")
    .filter(name => /\b(patchProjectGoal|startProjectGoal)\b/.test(readFileSync(`${here}/${name}`, "utf8")));
  expect(callers).toEqual([]);
});
