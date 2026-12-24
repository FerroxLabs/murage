// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A stale Create leaves a draft. The explicit goal action still transitions and
// wakes the lead together, and retrying Create never queues another wake.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, leadId: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const read = <T,>(sql: string, ...args: string[]): T[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Start lead", modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201); leadId = made.body.bot.id;
  await api("PATCH", `/api/bots/${leadId}`, { computer: "off", browser: false, composio: false });
}, 30000);
afterAll(async () => { await fixture?.close(); });

const goalBody = (clientId: string, extra: Record<string, unknown> = {}) => ({ clientId, purpose: "Ship the report", mode: "goal", members: [leadId], leadBotId: leadId, goal: { title: "Ship the report" }, startGoal: true, ...extra });

// MAIN-RULING :31925 (design r4 8.2, :31675, :31739): goal writes are retired in 1.0.26. An explicit Start of a draft goal answers 409 with
// "Boards were replaced by threads in this version" and changes nothing: the goal stays a draft at the same revision, no lead wake, no goal
// budget change. Ended with goals: "explicit Start queues one lead wake and budget". Kept: a retried Create answers the same project and queues nothing.
it("C creates a draft; an explicit Start is the retired-goal refusal and queues no lead wake or budget", async () => {
  const made = await api("POST", "/api/projects", goalBody("start-now"));
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  expect(made.body.startReason).toBe("Boards were replaced by threads in this version");
  const draft = (await api("GET", "/api/groups/start-now/project")).body.goal;
  expect(draft.state).toBe("draft");
  expect(read("SELECT id FROM room_requests WHERE group_id='start-now'")).toHaveLength(0);
  const budgets = read("SELECT * FROM project_budgets WHERE group_id='start-now'");
  expect(await api("PATCH", `/api/groups/start-now/project/goals/${draft.id}`, { action: "start", expectedRevision: draft.revision }))
    .toMatchObject({ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } });
  expect((await api("GET", "/api/groups/start-now/project")).body.goal).toMatchObject({ id: draft.id, state: "draft", revision: draft.revision });
  expect(read("SELECT id FROM room_requests WHERE group_id='start-now'")).toHaveLength(0);
  expect(read("SELECT * FROM project_budgets WHERE group_id='start-now'"), "the refused Start adds or changes no budget").toEqual(budgets);
  // a retried Create answers the same project and never starts it
  const again = await api("POST", "/api/projects", goalBody("start-now"));
  expect(again.status).toBe(200);
  expect(again.body.group.id).toBe("start-now");
  expect(again.body.startReason).toBe("Boards were replaced by threads in this version");
  expect(read("SELECT id FROM room_requests WHERE group_id='start-now' AND verb='wake'")).toHaveLength(0);
  expect(read("SELECT id FROM project_activity WHERE group_id='start-now' AND kind='goal_state' AND json_extract(detail,'$.to')='planning'")).toHaveLength(0);
}, 30000);

// MAIN-RULING :31925: with no lead the Start is refused by the same retired-goal line (it no longer reaches "Pick a lead first."); the draft stays.
it("C a Start without a lead is the retired-goal refusal and keeps the draft goal", async () => {
  const made = await api("POST", "/api/projects", goalBody("start-refused", { leadBotId: null }));
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  expect(made.body.startReason).toBe("Boards were replaced by threads in this version");
  const draft = (await api("GET", "/api/groups/start-refused/project")).body.goal;
  expect(draft.state).toBe("draft");
  expect(await api("PATCH", `/api/groups/start-refused/project/goals/${draft.id}`, { action: "start", expectedRevision: draft.revision }))
    .toMatchObject({ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } });
  expect((await api("GET", "/api/groups/start-refused/project")).body.goal).toMatchObject({ state: "draft", revision: draft.revision });
  expect(read("SELECT id FROM room_requests WHERE group_id='start-refused'")).toHaveLength(0);
}, 30000);

it("C without Start now the goal stays a draft, as before", async () => {
  const { startGoal: _startGoal, ...plain } = goalBody("start-later");
  expect((await api("POST", "/api/projects", plain)).status).toBe(200);
  expect((await api("GET", "/api/groups/start-later/project")).body.goal).toMatchObject({ state: "draft" });
}, 30000);

it("C Start now is strict: only true, and only with a goal", async () => {
  for (const body of [
    goalBody("start-strict-1", { goal: undefined }),
    goalBody("start-strict-2", { mode: "chat" }),
    goalBody("start-strict-3", { startGoal: false }),
    goalBody("start-strict-4", { startGoal: "yes" }),
  ]) expect((await api("POST", "/api/projects", body)).status, JSON.stringify(body)).toBe(400);
  expect(read("SELECT group_id FROM project_settings WHERE group_id LIKE 'start-strict-%'")).toHaveLength(0);
}, 30000);
