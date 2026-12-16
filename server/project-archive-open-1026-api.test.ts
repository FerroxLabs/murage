// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P04 part 1 (MAIN-RULING :22887 terms 1-2, design r4 :304/:470): Archive on an OPEN project runs no close turn; it is closed at once.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>, model: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const rows = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); } };
beforeAll(async () => {
  fixture = await launchVerificationServer({});
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("W-P04-ARCHIVE-OPEN: Archive on an open project queues no summary or lesson turn and the project reads closed at once", async () => {
  const ids: string[] = [];
  for (const name of ["ArchiveLead", "ArchiveMember"]) {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
    await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false }); ids.push(made.body.bot.id);
  }
  const made = await api("POST", "/api/projects", { clientId: "archive-open-1026", purpose: "Archive while open", mode: "chat", members: ids, leadBotId: ids[0] }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const closed = await api("POST", `/api/groups/${groupId}/project/close`, {});
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  // term (2): the closing message is the shipped fallback line (project-close.ts resume step 2), posted by the close itself
  const lines = ((await api("GET", `/api/threads/${made.body.group.threadId}/messages?limit=50`)).body?.messages ?? []).map((m: any) => String(m.text ?? ""));
  const closeTurns = rows("SELECT admission_key AS key FROM room_requests WHERE group_id=? AND (admission_key LIKE 'close:%' OR admission_key LIKE 'close-lesson:%')", groupId);
  expect({ closed: closed.status, lifecycle: project.lifecycle, closing: project.closing ?? false, closeTurns: closeTurns.length, fallback: lines.some((text: string) => text.startsWith("Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:")) }, JSON.stringify(closeTurns))
    .toEqual({ closed: 200, lifecycle: "closed", closing: false, closeTurns: 0, fallback: true });
}, 120_000);

async function leadAndMember(prefix: string) {
  const ids: string[] = [];
  for (const name of [`${prefix}Lead`, `${prefix}Member`]) {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
    await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false }); ids.push(made.body.bot.id);
  }
  return ids;
}
const closeTurnsOf = (groupId: string) => rows("SELECT admission_key AS key FROM room_requests WHERE group_id=? AND (admission_key LIKE 'close:%' OR admission_key LIKE 'close-lesson:%')", groupId);
const linesOf = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? []).map((m: any) => String(m.text ?? ""));

it("W-P04-ARCHIVE-ROUTINES: Archive of an open project with a routine pauses it and names it in the closing line, with no close turn", async () => {
  const ids = await leadAndMember("Routines");
  const made = await api("POST", "/api/projects", { clientId: "archive-routines-1026", purpose: "Archive with a routine", mode: "ongoing", members: ids, leadBotId: ids[0] }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const routine = await api("POST", "/api/routines", { botId: ids[1], name: "Weekly notes", prompt: "Write the weekly notes.", target: "room-goal", groupId, enabled: true, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  const closed = await api("POST", `/api/groups/${groupId}/project/close`, {});
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const after = ((await api("GET", "/api/routines")).body?.routines ?? []).find((r: any) => r.id === routine.body.routine.id);
  const closeTurns = closeTurnsOf(groupId);
  const closing = (await linesOf(made.body.group.threadId)).find((text: string) => text.startsWith("Project closed."));
  expect({ closed: closed.status, lifecycle: project.lifecycle, closeTurns: closeTurns.length, routineEnabled: after?.enabled, closing }, JSON.stringify(closeTurns))
    .toEqual({ closed: 200, lifecycle: "closed", closeTurns: 0, routineEnabled: false, closing: "Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:\nPaused routines:\nWeekly notes\nResume each routine when you want it to run again." });
}, 120_000);

it("W-P04-ARCHIVE-STOPGOAL: Archive with a paused goal asks for Stop the goal, then stops it and closes at once with no close turn", async () => {
  const ids = await leadAndMember("Goal");
  const made = await api("POST", "/api/projects", { clientId: "archive-stopgoal-1026", purpose: "Archive with a goal", mode: "goal", goal: { title: "Finish the draft" }, startGoal: true, members: ids, leadBotId: ids[0] }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const goal = () => rows("SELECT id, state, revision FROM project_goals WHERE group_id=? ORDER BY created_at DESC LIMIT 1", groupId)[0];
  const paused = await api("PATCH", `/api/groups/${groupId}/project/goals/${goal().id}`, { expectedRevision: goal().revision, action: "pause" });
  expect({ status: paused.status, state: goal().state }, JSON.stringify(paused.body)).toEqual({ status: 200, state: "paused" });
  const refused = await api("POST", `/api/groups/${groupId}/project/close`, {});
  const closed = await api("POST", `/api/groups/${groupId}/project/close`, { stopGoal: true });
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const closeTurns = closeTurnsOf(groupId);
  const closing = (await linesOf(made.body.group.threadId)).filter((text: string) => text.startsWith("Project closed."));
  expect({ refused: refused.status, closed: closed.status, lifecycle: project.lifecycle, goal: goal().state, closeTurns: closeTurns.length, closingLines: closing.length }, JSON.stringify({ refused: refused.body, closeTurns }))
    .toEqual({ refused: 409, closed: 200, lifecycle: "closed", goal: "stopped", closeTurns: 0, closingLines: 1 });
}, 120_000);
