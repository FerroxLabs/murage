// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement } from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { installDOMHarness, mount } from "../testing/dom-harness";
import type { Group } from "../state/store";
import ProjectSettingsDialog from "./ProjectSettingsDialog";

const cases = [
  "Missing member lead", "Board off", "Work on running project", "Still paused", "Closed project", "Settings Resume", "Old goal wake",
  "Old goal paused", "Old goal working", "Old goal planning", "Old goal sign-off", "Old goal sign-off, Board off",
  "Tagged work", "Tagged work, paused", "Wake after start", "Handoff trees", "Handoff trees, paused",
] as const;
/** MAIN :31925 / r4 prompt: the owner is never stuck. The 1.0.25 state each of these projects' old goal was left in. */
const oldGoalState: Partial<Record<Case, string>> = { "Old goal paused": "paused", "Old goal working": "working", "Old goal planning": "planning",
  "Old goal sign-off": "awaiting_signoff", "Old goal sign-off, Board off": "awaiting_signoff" };
/** MAIN :32088: the owner's send and a routine 1.0.25 queued and tagged with the project's working goal (activeRoomGoal, project-routines.ts),
 *  next to that goal's own wake. */
const tagged: Partial<Record<Case, "running" | "paused">> = { "Tagged work": "running", "Tagged work, paused": "paused" };
/** MAIN :32304: request trees 1.0.25 left open under its goal, each two levels deep (a parent waiting_bot on a waiting_bot child on a queued
 *  child; a child inherits its parent's goal tag, room-requests.ts:478). The root decides: the owner's room turn waiting on its asks and the
 *  owner's send (a bot room turn in the middle: the mixed case) are the owner's; a bot's room turn waiting on its asks (r6 H1) is the old goal's
 *  own work. The mixed tree's queued room turn is one the room dispatcher runs (room-dispatcher.ts:112), so it shows the owner's work running;
 *  a seeded ask has no delegation row, so this fixture never dispatches one and the owner's asks are checked as kept and untagged. */
const trees: Partial<Record<Case, "running" | "paused">> = { "Handoff trees": "running", "Handoff trees, paused": "paused" };
const treeRows = [
  // [tree, level, verb, from_kind, state]
  ["owner", 0, "room_turn", "owner", "waiting_bot"], ["owner", 1, "ask", "bot", "waiting_bot"], ["owner", 2, "ask", "bot", "queued"],
  ["bot", 0, "room_turn", "bot", "waiting_bot"], ["bot", 1, "ask", "bot", "waiting_bot"], ["bot", 2, "ask", "bot", "queued"],
  ["mixed", 0, "owner_send", "owner", "done"], ["mixed", 1, "room_turn", "bot", "waiting_bot"], ["mixed", 2, "room_turn", "bot", "queued"],
] as const;
type Case = typeof cases[number];
type Room = Pick<Group, "id" | "threadId">;
const transport = globalThis.fetch;
let fixture: VerificationServer;
let headers: Record<string, string>;
let member: string, formerLead: string, treeMember: string;
const rooms = new Map<Case, Room>();

async function api(method: string, path: string, body?: unknown, proof = headers) {
  const response = await transport(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", ...proof },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function setup(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  if (result.status >= 300) throw new Error(`Fixture ${method} ${path}: ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}

async function proveDesktop() {
  const { secret } = await setup("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}

function readRow(sql: string, groupId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return db.prepare(sql).get(groupId);
  } finally { db.close(); }
}

const goalRow = (groupId: string) => readRow("SELECT * FROM project_goals WHERE group_id=?", groupId);
const routineRow = (groupId: string) => readRow(`SELECT state,to_bot_id,work_item_id,project_goal_id,result_message_id,refusal,target_thread_id
  FROM room_requests WHERE group_id=? AND verb='routine' ORDER BY created_at DESC LIMIT 1`, groupId);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await proveDesktop();
  const model = (await setup("GET", "/api/instances")).instances.find((engine: { instanceId: string }) => engine.instanceId === "verification").models.options[0].id;
  for (const name of ["Routine member", "Former lead", "Tree member"]) {
    const { bot } = await setup("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    await setup("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    if (name === "Routine member") member = bot.id;
    else if (name === "Former lead") formerLead = bot.id;
    else treeMember = bot.id; // the tree rooms' own bot, so their work never delays another case's routine
  }
  for (const name of cases) {
    const bot = trees[name] ? treeMember : member;
    const { group } = await setup("POST", "/api/groups", { name, memberIds: [bot], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot } } });
    await setup("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Legacy work" } });
    rooms.set(name, { id: group.id, threadId: group.threadId });
  }
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    for (const [name, { id, threadId }] of rooms) {
      // The settings and goal a 1.0.25 installation left before the first 1.0.26 boot.
      db.prepare(`UPDATE project_settings SET run_state=?,lead_bot_id=?,parts=?,mode='conversation',closed_at=? WHERE group_id=?`)
        .run(name === "Work on running project" || tagged[name] === "running" || trees[name] === "running" ? "running" : "paused", name === "Missing member lead" ? formerLead : trees[name] ? treeMember : member,
          JSON.stringify({ board: name !== "Board off" && name !== "Settings Resume" && name !== "Old goal sign-off, Board off" }), name === "Closed project" ? 1 : null, id);
      db.prepare(`INSERT INTO project_goals (id,group_id,title,state,criteria,created_at,started_at) VALUES (?,?,'Legacy work',?,'[]',1,1)`)
        .run(`old-${id}`, id, name === "Still paused" ? "done" : oldGoalState[name] ?? "working");
      if (name === "Missing member lead") {
        // an ordinary wake with no goal, queued while the project was paused
        db.prepare(`INSERT INTO room_requests
          (id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,
           not_owner_audience,unattended,admission_key,state,created_at,project_goal_id,payload_text)
          VALUES ('ordinary-wake','ordinary-wake',?,'wake','owner',?,'desktop',?,?,'owner',0,0,'wake:ordinary','queued',?,NULL,?)`)
          .run(id, member, threadId, threadId, Date.now() - 60_000, JSON.stringify({ redirect: "Check the report" }));
      }
      if (tagged[name]) {
        const row = db.prepare(`INSERT INTO room_requests
          (id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,
           not_owner_audience,unattended,admission_key,state,created_at,project_goal_id,payload_text)
          VALUES (?,?,?,?,?,?,'desktop',?,?,'owner',0,?,?,'queued',?,?,?)`);
        row.run(`tagged-send:${id}`, `tagged-send:${id}`, id, "owner_send", "owner", member, threadId, threadId, 0, `owner-send:tagged:${id}`, Date.now() - 60_000, `old-${id}`, "Please sum up the notes");
        row.run(`tagged-routine:${id}`, `tagged-routine:${id}`, id, "routine", "routine", member, threadId, threadId, 1, `routine:tagged:${id}`, Date.now() - 59_000, `old-${id}`, "Write the weekly report");
      }
      if (trees[name]) {
        const row = db.prepare(`INSERT INTO room_requests
          (id,root_id,parent_id,group_id,verb,from_kind,from_bot_id,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,
           not_owner_audience,unattended,admission_key,state,created_at,finished_at,project_goal_id,payload_text)
          VALUES (?,?,?,?,?,?,?,?,'desktop',?,?,'owner',0,0,?,?,?,?,?,?)`);
        for (const [tree, level, verb, from, state] of treeRows) {
          const rid = (at: number) => `${tree}-tree-${at}:${id}`;
          row.run(rid(level), rid(0), level ? rid(level - 1) : null, id, verb, from, from === "bot" ? treeMember : null, treeMember, threadId, threadId,
            `${tree}-tree:${level}:${id}`, state, Date.now() - 62_000 + level, state === "done" ? Date.now() - 61_000 : null, `old-${id}`,
            level ? `Find the notes, step ${level}` : "Gather the notes");
        }
      }
      if (name === "Old goal wake" || oldGoalState[name] || tagged[name] || trees[name]) {
        db.prepare(`INSERT INTO room_requests
          (id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,
           not_owner_audience,unattended,admission_key,state,created_at,project_goal_id,payload_text)
          VALUES (?,?,?,'wake','owner',?,'desktop',?,?,'owner',0,0,?,'queued',?,?,?)`)
          .run(`retired-wake:${id}`, `retired-wake:${id}`, id, trees[name] ? treeMember : member, threadId, threadId, `wake:goal-start:old-${id}`, Date.now() - 60_000, `old-${id}`, '{"goal":"start"}');
      }
    }
  } finally { db.close(); }
  await fixture.restart();
  await proveDesktop();
  const groups = JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as Array<{ id: string; projectModel?: number }>;
  for (const [name, { id }] of rooms) {
    expect(groups.find(group => group.id === id)?.projectModel).toBe(2);
    // MAIN :32087: a goal 1.0.25 left waiting for sign-off is retired as it is, unchanged
    expect(goalRow(id)).toMatchObject(name === "Still paused" ? { state: "done" } : name === "Old goal paused" ? { state: "paused" }
      : oldGoalState[name] === "awaiting_signoff" ? { state: "awaiting_signoff", state_reason: null, revision: 0 }
      : { state: "paused", state_reason: "Paused by the update" });
  }
}, 90_000);

afterAll(async () => { await fixture?.close(); });

async function runRoutine(room: Room) {
  const { routine } = await setup("POST", "/api/routines", {
    name: "Ordinary report", prompt: "Write today's report", target: "room-goal", groupId: room.id, botId: member,
    runOn: "ember", schedule: { type: "once", at: Date.now() + 3_600_000 }, durationMinutes: 30,
  });
  return api("POST", `/api/routines/${routine.id}/run`);
}

// Waits without asserting: the caller's one expect shows whatever state the work reached, so a fault fails there and not at a wait.
async function settle(done: () => boolean, timeout: number) {
  for (const end = Date.now() + timeout; !done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 100));
}

async function outcome(room: Room) {
  await settle(() => {
    const row = routineRow(room.id);
    return Boolean(row && (row.refusal || ["done", "failed", "cancelled", "expired"].includes(String(row.state))));
  }, 15_000);
  return routineRow(room.id)!;
}

const opened = (room: Room) => `/api/groups/${room.id}/project`;
const resume = (room: Room) => api("POST", `${opened(room)}/control/resume`, {});

it.each(["migrated", "new"] as const)("explains why a project note cannot reach a lead in a %s project", async version => {
  const room = version === "migrated" ? rooms.get("Missing member lead")! : (await setup("POST", "/api/projects", {
    clientId: "sweep-new-project", purpose: "Project notes", mode: "bots", members: [member],
  })).group;
  const countWakes = () => readRow("SELECT count(*) AS n FROM room_requests WHERE group_id=? AND verb='wake'", room.id);
  const before = countWakes();
  const result = await api("POST", `${opened(room)}/control/redirect`, { clientId: "sweep-redirect-note", text: "Check the report" });
  expect({ result, wakes: countWakes() }).toEqual({
    result: { status: 409, body: { error: "not_allowed", reason: "This project has no lead to receive the note." } }, wakes: before,
  });
});

it.each(["Missing member lead", "Board off"] as const)("owner Resume restores ordinary work with %s", async name => {
  const room = rooms.get(name)!;
  const before = goalRow(room.id);
  const resumed = await resume(room);
  expect(resumed).toMatchObject({ status: 200, body: { settings: { runState: "running" } } });
  expect(goalRow(room.id)).toEqual(before);
  expect((await runRoutine(room)).status).toBe(201);
  const expected = { state: "done", to_bot_id: member, work_item_id: null, project_goal_id: null, result_message_id: expect.any(String),
    target_thread_id: room.threadId, refusal: null };
  if (name === "Missing member lead") {
    // Both receipts share the old two waits because the recovered wake can hold the admitted routine.
    await expect.poll(() => ({
      wake: readRow("SELECT state,refusal,result_message_id FROM room_requests WHERE group_id=? AND id='ordinary-wake'", room.id),
      routine: routineRow(room.id),
    }), { timeout: 2 * 15_000, interval: 100 }).toMatchObject({
      wake: { state: "done", refusal: null, result_message_id: expect.any(String) }, routine: expected,
    });
  } else {
    expect(await outcome(room)).toMatchObject(expected);
  }
  expect(goalRow(room.id)).toEqual(before);
}, 45_000);

it("runs an eligible routine despite a retired paused goal in a running migrated project", async () => {
  const room = rooms.get("Work on running project")!;
  expect((await runRoutine(room)).status).toBe(201);
  expect(await outcome(room)).toMatchObject({ state: "done", to_bot_id: member, work_item_id: null, project_goal_id: null, result_message_id: expect.any(String),
    target_thread_id: room.threadId, refusal: null });
}, 45_000);

it("still holds a routine when the project itself is paused", async () => {
  const room = rooms.get("Still paused")!;
  expect((await runRoutine(room)).status).toBe(201);
  expect(await outcome(room)).toMatchObject({ state: "queued", refusal: "project_paused", result_message_id: null });
});

it("still refuses Resume for a closed project and for a caller without owner proof", async () => {
  expect(await resume(rooms.get("Closed project")!)).toMatchObject({ status: 409, body: { reason: "This project is closed." } });
  const room = rooms.get("Board off")!;
  expect((await api("POST", `${opened(room)}/control/resume`, {}, {})).status).toBe(404);
});

it("keeps the migrated goal readable and refuses a legacy edit", async () => {
  const room = rooms.get("Work on running project")!;
  const before = goalRow(room.id)!;
  expect((await setup("GET", opened(room))).goal).toMatchObject({ id: before.id, title: "Legacy work" });
  const edit = await api("PATCH", `${opened(room)}/goals/${before.id}`, { expectedRevision: before.revision, title: "Changed legacy goal" });
  expect(edit.status).toBe(409);
  expect(goalRow(room.id)).toEqual(before);
});

it("Settings Resume shows the server's running answer for a migrated project with Board off", async () => {
  const room = rooms.get("Settings Resume")!;
  const project = await setup("GET", opened(room));
  const roster = await setup("GET", "/api/bots?messages=0");
  const group = (roster.groups as Group[]).find(group => group.id === room.id)!;
  const restore = installDOMHarness();
  // Only the transport is redirected. The dialog and project client handle the real HTTP result.
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    transport(new URL(input, fixture.info.url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }));
  try {
    mount(createElement(ProjectSettingsDialog, { group, members: roster.bots, project, initialTab: "advanced",
      onClose() {}, onContext() {}, onDelete() {} }));
    const button = [...document.querySelectorAll("button")].find(button => button.textContent === "Resume");
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
    const answer = () => ({
      notice: document.querySelector('[role="dialog"] [role="status"]')?.textContent ?? null,
      refusal: document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? null,
    });
    await vi.waitFor(() => expect(answer().notice ?? answer().refusal).toBeTruthy());
    expect({ ...answer(), runState: (await setup("GET", opened(room))).settings.runState })
      .toEqual({ notice: "Resumed", refusal: null, runState: "running" });
  } finally {
    restore();
    vi.unstubAllGlobals();
  }
}, 30_000);

it("owner Resume cannot change a retired goal or dispatch its old wake", async () => {
  const room = rooms.get("Old goal wake")!;
  const before = goalRow(room.id);
  expect((await resume(room)).status).toBe(200);
  expect(goalRow(room.id)).toEqual(before);
  expect((await runRoutine(room)).status).toBe(201);
  expect(await outcome(room)).toMatchObject({ state: "done", result_message_id: expect.any(String) });
  // the old goal's wake never ran and does not wait in the queue
  expect(readRow("SELECT state,dispatched_at,result_message_id FROM room_requests WHERE group_id=? AND id LIKE 'retired-wake:%'", room.id))
    .toMatchObject({ state: "cancelled", dispatched_at: null, result_message_id: null });
  expect(goalRow(room.id)).toEqual(before);
}, 45_000);

// MAIN :31739 and the r4 prompt: the owner is never stuck on migrated data. With the old goal left paused, working or planning by 1.0.25,
// Resume starts ordinary work, Pause holds it, Close works although the old goal never finished (project-close.ts:68-72 refused an
// active goal), Reopen works (project-settings.ts:181-184 leaves it paused until Resume), and no old goal work starts in any of them.
// MAIN :32087: an old goal left waiting for sign-off is retired the same way: Resume never refuses because of it (with Board off too),
// Pause and Stop all never change it, its result stays readable, the Inbox has no sign-off card for it (its buttons would only meet the
// retired route) and the row stays as 1.0.25 left it, so going back to 1.0.25 finds it waiting for sign-off.
const inboxGoals = async (room: Room) => ((await setup("GET", "/api/inbox?view=decisions")).projects as Array<{ groupId: string; goals: unknown[] }> | undefined)
  ?.find(row => row.groupId === room.id)?.goals ?? [];
it.each(["Old goal paused", "Old goal working", "Old goal planning", "Old goal sign-off", "Old goal sign-off, Board off"] as const)("the owner is never stuck with an old goal left %s", async name => {
  const room = rooms.get(name)!;
  const before = goalRow(room.id) as Record<string, unknown>;
  const oldWake = () => readRow("SELECT state,dispatched_at,result_message_id FROM room_requests WHERE group_id=? AND id LIKE 'retired-wake:%'", room.id);
  const runState = async () => (await setup("GET", opened(room))).settings as { runState: string; closedAt: number | null };
  const seen: Record<string, unknown> = {};
  seen.resume = (await resume(room)).status;
  expect((await runRoutine(room)).status).toBe(201);
  seen["work after Resume"] = (({ state, project_goal_id, refusal }) => ({ state, project_goal_id, refusal }))(await outcome(room) as any);
  seen["old goal wake after Resume"] = oldWake(); // before Close, which cancels whatever still waits
  seen.pause = (await api("POST", `${opened(room)}/control/pause`, {})).status;
  const routines = () => Number((readRow("SELECT count(*) AS n FROM room_requests WHERE group_id=? AND verb='routine'", room.id) as { n: number }).n);
  const ran = routines();
  expect((await runRoutine(room)).status).toBe(201);
  await expect.poll(routines, { timeout: 15_000 }).toBe(ran + 1); // the newest routine row is this run's
  seen["work after Pause"] = (({ state, refusal }) => ({ state, refusal }))(await outcome(room) as any);
  seen["stop all"] = (await api("POST", `${opened(room)}/control/stop`, {})).status;
  seen["old goal after Pause and Stop all"] = JSON.stringify(goalRow(room.id)) === JSON.stringify(before) ? "unchanged" : goalRow(room.id);
  const read = (await setup("GET", opened(room))).goal as { id: string; state: string; title: string } | null;
  seen["old goal read"] = read && { id: read.id, state: read.state, title: read.title };
  seen["Inbox goal cards"] = await inboxGoals(room);
  const closed = await api("POST", `${opened(room)}/close`, {});
  seen.close = closed.status === 200 ? 200 : `${closed.status} ${closed.body?.reason ?? closed.body?.error}`;
  if (closed.status === 200) await expect.poll(async () => (await runState()).closedAt !== null, { timeout: 30_000 }).toBe(true);
  seen.closed = (await runState()).closedAt !== null;
  const reopened = await api("POST", `${opened(room)}/reopen`, {});
  seen.reopen = reopened.status === 200 ? `200 ${(await runState()).runState}` : `${reopened.status} ${reopened.body?.reason ?? reopened.body?.error}`;
  seen["resume after Reopen"] = (await resume(room)).status;
  seen["run state"] = (await runState()).runState;
  seen["old goal"] = JSON.stringify(goalRow(room.id)) === JSON.stringify(before) ? "unchanged" : goalRow(room.id);
  seen["old goal wake"] = oldWake();
  expect(seen).toEqual({
    resume: 200, "work after Resume": { state: "done", project_goal_id: null, refusal: null },
    "old goal wake after Resume": { state: "cancelled", dispatched_at: null, result_message_id: null },
    pause: 200, "work after Pause": { state: "queued", refusal: "project_paused" }, "stop all": 200, "old goal after Pause and Stop all": "unchanged",
    "old goal read": { id: before.id, state: before.state, title: "Legacy work" }, "Inbox goal cards": [],
    close: 200, closed: true, reopen: "200 paused", "resume after Reopen": 200, "run state": "running",
    "old goal": "unchanged", "old goal wake": { state: "cancelled", dispatched_at: null, result_message_id: null },
  });
  // going back to 1.0.25 after this: the old goal row it reads is still there, unchanged, after another start
  await fixture.restart(); await proveDesktop();
  expect(goalRow(room.id)).toEqual(before);
  expect(before.state).toBe(oldGoalState[name] === "awaiting_signoff" ? "awaiting_signoff" : "paused");
}, 120_000);

// MAIN :32088: what the owner queued is never lost. The send and the routine 1.0.25 tagged with its goal run once each as ordinary work
// after the update (in a paused project the routine waits for Resume, as any routine does); the old goal's wake never runs.
it.each(["Tagged work", "Tagged work, paused"] as const)("the owner's tagged send and routine run once and the old goal's wake never, %s", async name => {
  const room = rooms.get(name)!;
  const rows = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      return Object.fromEntries((db.prepare(`SELECT verb,state,count(*) AS n,count(result_message_id) AS answered,count(dispatched_at) AS dispatched,count(project_goal_id) AS tagged
        FROM room_requests WHERE group_id=? AND verb IN ('owner_send','routine','wake') GROUP BY verb,state ORDER BY verb,state`).all(room.id) as any[])
        .map(({ verb, state, ...rest }) => [`${verb} ${state}`, { ...rest }]));
    } finally { db.close(); }
  };
  const settled = (verbs: string[]) => settle(() => verbs.every(verb => Object.keys(rows()).some(key => key === `${verb} done` || key === `${verb} failed`)), 20_000);
  const seen: Record<string, unknown> = {};
  if (tagged[name] === "paused") {
    await settled(["owner_send"]);
    seen["before Resume"] = rows();
    seen.resume = (await resume(room)).status;
  }
  await settled(["owner_send", "routine"]);
  seen["after the update"] = rows();
  await fixture.restart(); await proveDesktop();
  seen["after another start"] = rows();
  const once = {
    "owner_send done": { n: 1, answered: 1, dispatched: 1, tagged: 0 }, "routine done": { n: 1, answered: 1, dispatched: 1, tagged: 0 },
    "wake cancelled": { n: 1, answered: 0, dispatched: 0, tagged: 1 },
  };
  expect(seen).toEqual({
    ...(tagged[name] === "paused" ? { "before Resume": { "owner_send done": once["owner_send done"], "routine queued": { n: 1, answered: 0, dispatched: 0, tagged: 0 },
      "wake cancelled": once["wake cancelled"] }, resume: 200 } : {}),
    "after the update": once, "after another start": once,
  });
}, 90_000);

// Item 4 of the r5 brief: owner Resume itself cancels a wake that names a retired goal. No 1.0.26 path queues one after the boot step
// (step 0 cancels every such wake at each start and the goal route is retired), so the wake is written while the app runs, as a
// 1.0.25 copy sharing the data folder would; Resume must cancel it before the dispatcher can pick it up.
it("owner Resume cancels a retired goal's wake queued after the start", async () => {
  const room = rooms.get("Wake after start")!;
  const before = goalRow(room.id);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare(`INSERT INTO room_requests
      (id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,
       not_owner_audience,unattended,admission_key,state,created_at,project_goal_id,payload_text)
      VALUES (?,?,?,'wake','owner',?,'desktop',?,?,'owner',0,0,?,'queued',?,?,?)`)
      .run(`late-wake:${room.id}`, `late-wake:${room.id}`, room.id, member, room.threadId, room.threadId, `wake:goal-start:late-${room.id}`, Date.now(), before!.id, '{"goal":"start"}');
  } finally { db.close(); }
  const seen: Record<string, unknown> = {};
  seen.resume = (await resume(room)).status;
  seen.routine = (await runRoutine(room)).status;
  seen["work after Resume"] = (({ state, refusal, result_message_id }) => ({ state, refusal, answered: typeof result_message_id === "string" }))(await outcome(room) as any);
  seen["late wake"] = readRow("SELECT state,dispatched_at,result_message_id,outcome_note FROM room_requests WHERE group_id=? AND id LIKE 'late-wake:%'", room.id);
  seen["old goal"] = JSON.stringify(goalRow(room.id)) === JSON.stringify(before) ? "unchanged" : goalRow(room.id);
  expect(seen).toEqual({
    resume: 200, routine: 201, "work after Resume": { state: "done", refusal: null, answered: true },
    "late wake": { state: "cancelled", dispatched_at: null, result_message_id: null, outcome_note: "project-update-1026" }, "old goal": "unchanged",
  });
}, 45_000);

// MAIN :32304 (H1 of r6, project-updates.ts cancelRetiredGoalWork): the update decides per request tree, never per row. The owner's trees
// are never cancelled and lose the old goal's tag on every open row, so they run as ordinary work (the mixed tree's room turn runs); the
// old goal's own bot tree is cancelled whole through the tree path, root included, so none of it is left waiting_bot on a child that will
// never answer and the thread can archive. In the paused project the server is then killed (no
// orderly stop) and started again, so the update step runs again over its own result before Resume; nothing changes and nothing runs twice.
it.each(["Handoff trees", "Handoff trees, paused"] as const)("the owner's open trees run and the old goal's bot tree ends whole, %s", async name => {
  const room = rooms.get(name)!;
  const snapshot = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const seen: Record<string, string> = {};
      for (const [tree, level] of treeRows) {
        const row = db.prepare("SELECT state,outcome_note,project_goal_id IS NOT NULL AS tagged FROM room_requests WHERE id=?").get(`${tree}-tree-${level}:${room.id}`) as any;
        seen[`${tree} ${level}`] = row ? `${row.state}${row.state === "cancelled" ? ` ${row.outcome_note}` : ""}${row.tagged ? " tagged" : ""}` : "missing";
      }
      return seen;
    } finally { db.close(); }
  };
  // the mixed tree's queued room turn ran and the bot tree ended: the update has made all its decisions
  const ended = (seen: Record<string, string>) => seen["mixed 2"] === "done" && !/^(queued|waiting)/.test(seen["bot 0"]);
  const decided = {
    "owner 0": "waiting_bot", "owner 1": "waiting_bot", "owner 2": "queued",
    "bot 0": "cancelled project-update-1026 tagged", "bot 1": "cancelled cancelled with the request that asked tagged",
    "bot 2": "cancelled cancelled with the request that asked tagged",
    "mixed 0": "done tagged", "mixed 1": "waiting_bot", "mixed 2": "done",
  };
  const seen: Record<string, unknown> = {};
  if (trees[name] === "paused") {
    await settle(() => ended(snapshot()), 30_000);
    seen["before Resume"] = snapshot();
    fixture.child.kill("SIGKILL");
    await new Promise(resolve => fixture.child.exitCode !== null || fixture.child.signalCode !== null ? resolve(null) : fixture.child.once("exit", resolve));
    await fixture.restart(); await proveDesktop();
    seen["after a killed start"] = snapshot();
    seen.resume = (await resume(room)).status;
  }
  await settle(() => ended(snapshot()), 30_000);
  seen["after the update"] = snapshot();
  await fixture.restart(); await proveDesktop();
  seen["after another start"] = snapshot();
  expect(seen).toEqual({
    ...(trees[name] === "paused" ? { "before Resume": decided, "after a killed start": decided, resume: 200 } : {}),
    "after the update": decided, "after another start": decided,
  });
}, 120_000);
