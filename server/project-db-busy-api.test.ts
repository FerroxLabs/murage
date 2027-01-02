// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// DBBUSY-1018 on a real server. Owner writes claim the writer lock up front (write-tx.ts beginWrite), so:
//  - project reads (project, board, activity, usage, brief versions) keep a read-only frame and still answer while another
//    connection holds the writer lock (a search-index merge slice, a long owner write);
//  - a project create or close that cannot get the lock in time answers the 503 busy reply (code DATABASE_BUSY, Retry-After),
//    never the 400 "check the fields" or the 500 "could not finish". What these tests prove is the FIRST lock grab: a create
//    or close refused there has written nothing yet. They do not make the whole request atomic: create commits its row
//    before materialization, close stops running work before its final write, and an optional Start still reports a busy
//    lock as its start reason (project-new.ts). A busy error after those points leaves recoverable, already committed steps.
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, leadId: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json().catch(() => null) as any };
};
const projectBody = (clientId: string) => ({ clientId, purpose: "Keep answering", mode: "goal", members: [leadId], leadBotId: leadId, goal: { title: "Keep answering" } });
/** Another connection takes the writer lock on the fixture's messages.db, as a merge slice or a long write would. */
function holdWriter(): () => void {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=10000");
  db.exec("BEGIN IMMEDIATE");
  return () => { try { if (db.isTransaction) db.exec("ROLLBACK"); } finally { db.close(); } };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Busy lead", modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201); leadId = made.body.bot.id;
  await api("PATCH", `/api/bots/${leadId}`, { computer: "off", browser: false, composio: false });
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("project GETs still answer while another connection holds the writer lock", async () => {
  const made = await api("POST", "/api/projects", projectBody("held-read"));
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const release = holdWriter();
  try {
    for (const path of ["/api/groups/held-read/project", "/api/groups/held-read/board", "/api/groups/held-read/activity",
      "/api/groups/held-read/usage", "/api/groups/held-read/project/brief/versions"]) {
      const answer = await api("GET", path);
      expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    }
  } finally { release(); }
}, 60000);

it("a project create that cannot get the writer lock answers 503 busy, and a retry after it creates the project", async () => {
  const release = holdWriter();
  let held;
  try { held = await api("POST", "/api/projects", projectBody("held-create")); } finally { release(); }
  expect(held.status, JSON.stringify(held.body)).toBe(503);
  expect(held.body.code).toBe("DATABASE_BUSY");
  expect(held.retryAfter).not.toBeNull();
  const again = await api("POST", "/api/projects", projectBody("held-create"));
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect((await api("GET", "/api/groups/held-create/project")).status).toBe(200);
}, 60000);

it("a project close that cannot get the writer lock answers 503 busy and leaves the project open", async () => {
  expect((await api("POST", "/api/projects", projectBody("held-close"))).status).toBe(200);
  const release = holdWriter();
  let held;
  try { held = await api("POST", "/api/groups/held-close/project/close", {}); } finally { release(); }
  expect(held.status, JSON.stringify(held.body)).toBe(503);
  expect(held.body.code).toBe("DATABASE_BUSY");
  const project = await api("GET", "/api/groups/held-close/project");
  expect(project.status).toBe(200);
  expect(project.body.closing).toBe(false);
  expect(project.body.lifecycle).toBe("open");
}, 60000);

const read = <T,>(sql: string, ...args: string[]): T[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
};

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

/** An open project whose room bulletin was "Old rules" when it began; its instructions are then saved as "New rules". */
const savedProject = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name: `${name} lead` })).body.bot;
  const created = await api("POST", "/api/groups", {
    name, memberIds: [bot.id],
    setup: { bulletin: "Old rules", defaultResponder: { kind: "everyone" } },
    channelProject: { goal: "Ship the catalogue." },
  });
  expect(created.status).toBe(201);
  const id = created.body.group.id as string;
  const saved = await api("PATCH", `/api/groups/${id}`, { bulletin: "New rules" });
  expect(saved.status).toBe(200);
  return { id, bot, saved };
};

/** The next group frame for this room after `act`, read off the real event stream. */
const nextGroupFrame = async (id: string, act: () => Promise<unknown>) => {
  const stream: SseRecorder = await openSse(`${fixture.info.url}/api/events`, headers);
  try {
    await stream.until((frame) => frame.kind === "hello");
    await act();
    return (await stream.until((frame) => frame.kind === "group" && frame.group?.id === id)).group;
  } finally { stream.close(); }
};

it("the PATCH answer carries the saved instructions", async () => {
  const { saved } = await savedProject("Answer room");
  expect(saved.body.group.bulletin).toBe("New rules");
});

it("a later group frame (the read mark's broadcast) still carries the saved instructions", async () => {
  const { id } = await savedProject("Frame room");
  const frame = await nextGroupFrame(id, () => api("POST", `/api/groups/${id}/read`, { unread: true }));
  expect(frame.bulletin).toBe("New rules");
});

it("hydration carries the saved instructions", async () => {
  const { id } = await savedProject("Hydration room");
  const hydrated = (await api("GET", "/api/bots")).body.groups.find((group: any) => group.id === id);
  expect(hydrated.bulletin).toBe("New rules");
});

it("the team export carries the saved instructions", async () => {
  const { bot } = await savedProject("Export room");
  const preview = await api("POST", "/api/teams/export", { format: "package", action: "preview", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [] } });
  expect(preview.status).toBe(200);
  expect(preview.body.markdown).toContain("New rules");
  expect(preview.body.markdown).not.toContain("Old rules");
});

it("the zip package export carries the saved instructions", async () => {
  const { bot } = await savedProject("Zip room");
  const preview = await api("POST", "/api/packages/export", { action: "preview", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [] } });
  expect(preview.status).toBe(200);
  const manifest = preview.body.files.find((file: any) => file.path === "manifest.json")?.content ?? "";
  expect(manifest).toContain("New rules");
  expect(manifest).not.toContain("Old rules");
});

it("an ended project shows the text End wrote back, then the room's own later edits", async () => {
  const { id } = await savedProject("Ended room");
  const ended = await api("PATCH", `/api/groups/${id}`, { channelProject: null });
  expect(ended.body.group.bulletin).toBe("New rules");
  const edited = await api("PATCH", `/api/groups/${id}`, { bulletin: "Room rules" });
  expect(edited.body.group.bulletin).toBe("Room rules");
  const frame = await nextGroupFrame(id, () => api("POST", `/api/groups/${id}/read`, { unread: true }));
  expect(frame.bulletin).toBe("Room rules");
});
