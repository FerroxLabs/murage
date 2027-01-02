// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P04 part 1 (MAIN-RULING :22887 terms 1-2, design r4 :304/:470): Archive on an OPEN project runs no close turn; it is closed at once.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>, model: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
/** MAIN-RULING :31925 (design r4 8.2): an old goal write is the retired-goal refusal and leaves the stored goal's state and revision as they were. */
async function goalWriteRefused(groupId: string, goalId: string, body: Record<string, unknown>) {
  const stored = () => ({ ...rows("SELECT state, revision FROM project_goals WHERE id=?", goalId)[0] });
  const before = stored(), written = await api("PATCH", `/api/groups/${groupId}/project/goals/${goalId}`, body);
  expect({ status: written.status, body: written.body, goal: stored() }).toEqual({ ...{ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } }, goal: before });
}
const rows = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); } };
const signoffReply = 'Please check.\n<murage-goal>{"v":2,"status":"done"}</murage-goal>';
beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    dumpLog: true,
    instrumentationSource: `
      process.env.FAKE_CLAUDE_HOLD_MARKER = "Hold the retired tool turn";
      process.env.FAKE_CLAUDE_HOLD_GATE = process.env.MURAGE_DATA_DIR + "/release-retired-tool";
      process.env.FAKE_CLAUDE_HOLD_SEEN = process.env.MURAGE_DATA_DIR + "/retired-tool-entered";
      const fs = await import("node:fs"), path = await import("node:path");
      const file = path.join(process.env.MURAGE_DATA_DIR, "config.json");
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const status of ["assign", "review"]) {
        cfg.instances["legacy-" + status] ??= { ...cfg.instances.verification };
      }
      cfg.instances.signoff = { ...cfg.instances.verification, environment: {
        ...cfg.instances.verification.environment,
        FAKE_CLAUDE_SCRIPT: JSON.stringify(Array(2).fill([["text", ${JSON.stringify(signoffReply)}]])),
        FAKE_CLAUDE_DUMP_EACH_TURN: "1",
        FAKE_CLAUDE_HOLD_MARKER: "Request signoff",
        FAKE_CLAUDE_HOLD_GATE: path.join(process.env.MURAGE_DATA_DIR, "release-signoff"),
      } };
      fs.writeFileSync(file, JSON.stringify(cfg));
    `,
  });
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
const linesOf = async (threadId: string): Promise<string[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? []).map((m: any) => String(m.text ?? ""));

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

// Ended with goals (MAIN :31925, :32087): "Archive with a paused goal asks for Stop the goal". Start is refused, and a goal 1.0.25 left paused
// is retired: Archive closes at once with no close turn and never changes it. Close still asks to stop a goal 1.0.26 runs: project-close.test.ts.
it("W-P04-ARCHIVE-STOPGOAL: Start is refused, and Archive with a retired paused goal closes at once with no close turn and leaves the goal as it was", async () => {
  const ids = await leadAndMember("Goal");
  const made = await api("POST", "/api/projects", { clientId: "archive-stopgoal-1026", purpose: "Archive with a goal", mode: "goal", goal: { title: "Finish the draft" }, members: ids, leadBotId: ids[0] }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const goal = () => rows("SELECT id, state, revision FROM project_goals WHERE group_id=? ORDER BY created_at DESC LIMIT 1", groupId)[0];
  await goalWriteRefused(groupId, goal().id, { expectedRevision: goal().revision, action: "start" });
  // the goal as 1.0.25 left it: paused
  seedDb(db => db.prepare("UPDATE project_goals SET state='paused' WHERE id=?").run(goal().id));
  const kept = { ...goal() };
  const closed = await api("POST", `/api/groups/${groupId}/project/close`, {});
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const closeTurns = closeTurnsOf(groupId);
  const closing = (await linesOf(made.body.group.threadId)).filter((text: string) => text.startsWith("Project closed."));
  expect({ closed: closed.status, lifecycle: project.lifecycle, goal: { ...goal() }, closeTurns: closeTurns.length, closingLines: closing.length }, JSON.stringify({ closed: closed.body, closeTurns }))
    .toEqual({ closed: 200, lifecycle: "closed", goal: kept, closeTurns: 0, closingLines: 1 });
}, 120_000);

// W-CLOSEBOOT (ASTRA pass 2 on fe5f10e127, index.ts projectCloseDeps): a close interrupted at Step 2 resumes at boot. Another screen opened a task
// thread, so the close line must go to the project's Main once, keep the summary already stored on the thread its request targeted, and never
// re-post a Step 2 line an earlier boot already wrote on another task thread. Fixture state only: legacy-shaped close rows; the restart is real.
const seedDb = (run: (db: DatabaseSync) => void) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); run(db); } finally { db.close(); } };
function seedStatusLine(db: DatabaseSync, threadId: string, id: string, text: string) {
  const at = Date.now();
  const seq = (db.prepare("SELECT MAX(seq) AS s FROM messages WHERE thread_id=?").get(threadId) as { s: number | null }).s;
  db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json, seq) VALUES (?, ?, ?, 'bot', 'text', ?, ?, ?)")
    .run(threadId, id, at, text, JSON.stringify({ id, at, role: "bot", kind: "text", text, actorKind: "murage", murage: { kind: "status" } }), seq === null ? null : seq + 1);
}
const seedStep2 = (db: DatabaseSync, groupId: string, summaryRequestId: string | null) =>
  db.prepare("INSERT INTO project_activity(id,group_id,at,kind,actor,request_id,detail) VALUES(?,?,?,'close','owner',?,?)")
    .run(`legacy-close-${groupId}`, groupId, Date.now(), summaryRequestId, JSON.stringify({ closeSeq: 1, step: 2, summaryRequestId }));
function seedSummary(db: DatabaseSync, groupId: string, threadId: string, botId: string, notOwner: boolean, key = `close:${groupId}:1`) {
  const requestId = `legacy-close-request-${groupId}`, summaryId = `legacy-summary-${groupId}`;
  seedStatusLine(db, threadId, summaryId, "Legacy summary stored on B.");
  db.prepare(`INSERT INTO room_requests(id,root_id,group_id,target_thread_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,priority,state,created_at,finished_at,result_message_id)
    VALUES(?,?,?,?,'wake','murage',?,'server',?,'legacy',?,0,?,'coordinator','done',?,?,?)`)
    .run(requestId, requestId, groupId, threadId, botId, threadId, Number(notOwner), key, Date.now() - 1, Date.now(), summaryId);
  return requestId;
}
const openThread = async (groupId: string) => ((await api("GET", "/api/bots")).body.groups as any[]).find((g) => g.id === groupId)?.threadId ?? null;
async function restartFixture() {
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
async function projectWithTask(prefix: string) {
  const ids = await leadAndMember(prefix);
  const made = await api("POST", "/api/projects", { clientId: `close-boot-${prefix}`, purpose: "Close resumed at boot", mode: "chat", members: ids, leadBotId: ids[0] }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, main = made.body.group.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await openThread(groupId)), notMain: b !== main }).toEqual({ open: b, notMain: true });
  return { ids, groupId, main, b };
}
const closeLines = (threads: Record<string, string>) => rows(`SELECT thread_id AS t, text FROM messages WHERE text LIKE '%Deliverables:%' AND thread_id IN (${Object.values(threads).map(() => "?").join(",")}) ORDER BY rowid`, ...Object.values(threads))
  .map((row) => ({ thread: Object.keys(threads).find((name) => threads[name] === row.t) ?? row.t, text: String(row.text) }));

it("W-CLOSEBOOT-SUMMARY: thread B is open; a Step 2 close whose summary is stored on B posts once on Main at boot with that summary", async () => {
  const { ids, groupId, main, b } = await projectWithTask("BootSum");
  seedDb(db => seedStep2(db, groupId, seedSummary(db, groupId, b, ids[0], false)));
  await restartFixture();
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  expect({ lifecycle: project.lifecycle, lines: closeLines({ Main: main, B: b }) })
    .toEqual({ lifecycle: "closed", lines: [{ thread: "Main", text: "Legacy summary stored on B.\nDeliverables:" }] });
}, 120_000);

it.each(["recorded", "current"] as const)("W-CLOSEBOOT-AUDIENCE: a non-owner %s audience gets a fallback on restart", async (audience) => {
  const { ids, groupId, main, b } = await projectWithTask(`BootAudience${audience}`);
  await fixture.stop();
  seedDb(db => {
    const requestId = seedSummary(db, groupId, b, ids[0], audience === "recorded");
    seedStep2(db, groupId, requestId);
    if (audience === "current") {
      db.prepare("INSERT INTO memory_scopes VALUES (?,'conversation',?,'[]',1)").run(`scope-${b}`, b);
      db.prepare("INSERT INTO memory_scope_bindings VALUES (?,?,'human-thread',?,2,'granted',?)")
        .run(`human-thread:${b}`, `scope-${b}`, b, JSON.stringify({ personId: "fixture-contact", bindingId: "fixture-binding", revision: 2 }));
    }
  });
  await restartFixture();
  expect(closeLines({ Main: main, B: b }).map(line => line.text))
    .toEqual(["Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:"]);
}, 120_000);

it("W-GOALCLOSEBOOT: legacy Step 2 posts the signed-off goal's summary once on Main", async () => {
  const { ids, groupId, main, b } = await projectWithTask("BootGoalSummary");
  const goalId = `legacy-signed-goal-${groupId}`;
  seedDb(db => {
    db.prepare("INSERT INTO project_goals(id,group_id,title,criteria,state,review,created_at,started_at) VALUES(?,?,'Signed goal','[]','done',0,1,1)")
      .run(goalId, groupId);
    const requestId = seedSummary(db, groupId, b, ids[0], false, `goal-close:${groupId}:${goalId}`);
    db.prepare("INSERT INTO project_activity(id,group_id,at,kind,actor,goal_id,request_id,detail) VALUES(?,?,?,'close','owner',?,?,?)")
      .run(`legacy-close-${groupId}`, groupId, Date.now(), goalId, requestId, JSON.stringify({ goalSummary: goalId, step: 2, summaryRequestId: requestId }));
  });
  await restartFixture();
  expect(closeLines({ Main: main, B: b })).toEqual([{ thread: "Main", text: "Legacy summary stored on B.\nDeliverables:" }]);
}, 120_000);

it("W-CLOSEBOOT-ONCE: a Step 2 line already written on B, then task C opened; the boot resume posts no second close line anywhere", async () => {
  const { groupId, main, b } = await projectWithTask("BootOnce");
  const fallback = "Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:";
  // the deterministic id Store.appendProjectCloseMessage gave the line when a pre-switch Step 2 posted it on B
  const lineId = `project-${createHash("sha256").update(JSON.stringify([b, `close:${groupId}:1`])).digest("hex")}`;
  seedDb((db) => { seedStatusLine(db, b, lineId, fallback); seedStep2(db, groupId, null); });
  const c = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread C" })).body.task.threadId as string;
  expect((await openThread(groupId))).toBe(c);
  await restartFixture();
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  expect({ lifecycle: project.lifecycle, lines: closeLines({ Main: main, B: b, C: c }) })
    .toEqual({ lifecycle: "closed", lines: [{ thread: "B", text: fallback }] });
}, 120_000);

it("W-ARCHIVE-MAIN: Archive with a task open writes its only closing line to Main", async () => {
  const { groupId, main, b } = await projectWithTask("ArchiveMain");
  const closed = await api("POST", `/api/groups/${groupId}/project/close`, {});
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const lines = await Promise.all([main, b].map(linesOf));
  expect({ status: closed.status, lifecycle: project.lifecycle, turns: closeTurnsOf(groupId), lines: lines.map(thread => thread.filter(text => text.startsWith("Project closed."))) })
    .toEqual({ status: 200, lifecycle: "closed", turns: [], lines: [["Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:"], []] });
}, 120_000);

it.each(["foreign-group", "foreign-thread"] as const)("W-CLOSEBOOT-FOREIGN: a %s summary cannot be read by the closing project", async (mode) => {
  const { ids, groupId, main, b } = await projectWithTask(`BootBound${mode}`);
  const foreign = await projectWithTask(`Other${mode}`);
  const source = mode === "foreign-thread" ? foreign.b : b;
  const requestGroup = mode === "foreign-group" ? foreign.groupId : groupId;
  await fixture.stop();
  seedDb(db => seedStep2(db, groupId, seedSummary(db, requestGroup, source, ids[0], false)));
  await restartFixture();
  const project = (await api("GET", `/api/groups/${groupId}/project`)).body;
  expect({ lifecycle: project.lifecycle, text: closeLines({ Main: main, B: b }).map(line => line.text) })
    .toEqual({ lifecycle: "closed", text: ["Project closed. 0 cards done. 0 cards cancelled.\nDeliverables:"] });
}, 90_000);

it("W-P10E-FORGET: retained project, board and brief reads and legacy export do not return forgotten words", async () => {
  const marker = "A forgettable note about the sample inventory";
  const ids = await leadAndMember("ForgetRead");
  const made = await api("POST", "/api/projects", { clientId: "legacy-forget-reads", purpose: "Legacy reads", mode: "goal", goal: { title: marker }, members: ids, leadBotId: ids[0] });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, threadId = made.body.group.threadId as string;
  const projectPath = `/api/groups/${groupId}/project`, boardPath = `/api/groups/${groupId}/board`;
  const opened = await api("GET", projectPath);
  const brief = await api("PATCH", `${projectPath}/brief`, { expectedVersion: opened.body.brief.version, summary: marker, doneMeans: marker, rules: marker });
  expect(brief.status).toBe(200);
  const versionPath = `${projectPath}/brief/versions/${brief.body.brief.version}`;
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { threadId, text: marker, sendId: "legacy-forget-source" });
  expect(sent.status).toBe(202);
  let sourceId: string | undefined;
  await expect.poll(async () => {
    const thread = await api("GET", `/api/threads/${threadId}/messages?limit=100`);
    sourceId = thread.body?.messages?.find((line: any) => line.role === "user" && line.text === marker)?.id;
    return Boolean(sourceId);
  }, { timeout: 15_000 }).toBe(true);
  const card = await api("POST", `${boardPath}/cards`, { clientId: "legacy-forget-card", title: marker, description: marker });
  expect(card.status).toBe(200);
  seedDb(db => db.prepare("UPDATE project_work_items SET source_message_ids=? WHERE id=?").run(JSON.stringify([sourceId]), card.body.card.id));
  seedDb(db => db.prepare("INSERT INTO project_activity(id,group_id,at,kind,actor,work_item_id,detail) VALUES(?,?,?,'card_result','server',?,?)")
    .run(`old-note-${groupId}`, groupId, Date.now(), card.body.card.id, JSON.stringify({ review: "changes", notes: marker })));
  const activityPath = `/api/groups/${groupId}/activity?card=${card.body.card.id}`;
  expect(JSON.stringify((await api("GET", activityPath)).body)).toContain(marker);
  const kept = await api("POST", `${boardPath}/cards`, { clientId: "legacy-unrelated-card", title: "Keep the unrelated card" });
  expect(kept.status).toBe(200);
  expect((await api("GET", versionPath)).body.brief.summary).toBe(marker);
  expect((await api("GET", boardPath)).body.cards.find((entry: any) => entry.id === card.body.card.id).title).toBe(marker);

  const folder = realpathSync(mkdtempSync(join(tmpdir(), "project-legacy-export-")));
  try {
    expect((await api("PUT", `${projectPath}/work-roots`, { expectedRevision: opened.body.settings.revision, roots: [{ path: folder }] })).status).toBe(200);
    const exportBrief = () => api("POST", `${projectPath}/export-brief`, { workRootIndex: 0 });
    const output = join(folder, `project-brief-${groupId}-v${brief.body.brief.version}.md`);
    expect((await exportBrief()).status).toBe(200);
    expect(readFileSync(output, "utf8")).toContain(marker);
    unlinkSync(output);

    const forgot = await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${threadId}:${sourceId}` });
    expect(forgot.status).toBe(200);
    const after = await api("GET", projectPath);
    const board = await api("GET", boardPath);
    const legacy = await api("GET", versionPath);
    const exported = await exportBrief();
    expect.soft({ status: after.status, stale: JSON.stringify(after.body).includes(marker) }).toEqual({ status: 200, stale: false });
    expect.soft({ status: board.status, card: board.body.cards.find((entry: any) => entry.id === card.body.card.id)?.number, kept: board.body.cards.find((entry: any) => entry.id === kept.body.card.id)?.title, stale: JSON.stringify(board.body).includes(marker) })
      .toEqual({ status: 200, card: card.body.card.number, kept: "Keep the unrelated card", stale: false });
    const replay = await api("POST", `${boardPath}/cards`, { clientId: "legacy-forget-card", title: "An inventory card" });
    expect.soft({ status: replay.status, card: replay.body.card?.id, stale: JSON.stringify(replay.body).includes(marker) })
      .toEqual({ status: 200, card: card.body.card.id, stale: false });
    const activity = await api("GET", activityPath);
    expect.soft({ status: activity.status, review: activity.body.items?.some((entry: any) => entry.detail?.review === "changes"), stale: JSON.stringify(activity.body).includes(marker) })
      .toEqual({ status: 200, review: true, stale: false });
    expect.soft({ status: legacy.status, stale: JSON.stringify(legacy.body).includes(marker) }).toEqual({ status: 409, stale: false });
    expect.soft({ status: exported.status, files: readdirSync(folder) }).toEqual({ status: 409, files: [] });
    const outdated = await api("PATCH", `${projectPath}/brief`, { expectedVersion: 0, summary: "An update" });
    expect.soft({ status: outdated.status, stale: JSON.stringify(outdated.body).includes(marker) }).toEqual({ status: 409, stale: false });
    const replaced = await api("PATCH", `${projectPath}/brief`, { expectedVersion: brief.body.brief.version, rules: "A new rule" });
    expect.soft({ status: replaced.status, rules: replaced.body.brief?.rules, stale: JSON.stringify(replaced.body).includes(marker) }).toEqual({ status: 200, rules: "A new rule", stale: false });
    const restored = await api("PATCH", `${projectPath}/brief`, { expectedVersion: brief.body.brief.version + 1, restoreVersion: brief.body.brief.version });
    expect.soft({ status: restored.status, stale: JSON.stringify(restored.body).includes(marker) }).toEqual({ status: 409, stale: false });
  } finally { rmSync(folder, { recursive: true, force: true }); }
}, 120_000);

it.each(["restart", "upgrade-owed", "quoted"] as const)("W-P10E-WORDS-%s: old project prose stays out of reads, room turns and End across a restart", async (boot) => {
  const marker = "A retired inventory checklist";
  const core = await launchVerificationServer({}, undefined, {
    instrumentationSource: "process.env.MURAGE_MEMCORE = '1';",
    turnLog: { replies: ["Inventory received."] },
    dumpLog: true,
  });
  let secret: string;
  const refresh = async () => {
    ({ secret } = await (await fetch(core.info.url + "/api/desktop-secret")).json() as { secret: string });
  };
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(core.info.url + route, {
      method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    await refresh();
    const instance = (await call("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "verification");
    const bot = await call("POST", "/api/bots", { name: "Inventory bot", modelSelection: { instanceId: "verification", model: instance.models.options[0].id } });
    expect(bot.status).toBe(201);
    const make = (clientId: string, prose: string) => call("POST", "/api/projects", {
      clientId, purpose: "Inventory", mode: "goal", members: [bot.body.bot.id], leadBotId: bot.body.bot.id,
      goal: { title: prose }, brief: { summary: prose, doneMeans: prose, rules: prose },
    });
    if (boot === "quoted") return await checkQuotedNote(call, make);
    const old = await make("old-inventory-before-forget", marker);
    const unrelated = await make("unrelated-before-forget", "Review the supplier invoices");
    expect(unrelated.status).toBe(200);
    const unrelatedPath = `/api/groups/${unrelated.body.group.id}/project`;
    const beforeForget = (await call("GET", unrelatedPath)).body;
    expect(beforeForget.goal.title).toBe("Review the supplier invoices");
    expect(old.status).toBe(200);
    const { id, threadId } = old.body.group;
    const projectPath = `/api/groups/${id}/project`;
    expect(JSON.stringify((await call("GET", projectPath)).body)).toContain(marker);
    const forgotten = await call("POST", "/api/memory/action", { action: "notes-forget", phrase: marker, idempotencyKey: `${Date.now()}-fixture-words-forget` });
    expect(forgotten.status).toBe(200);
    await restartAfterForget(core, boot, bot.body.bot.id, marker);
    await refresh();

    const project = await call("GET", projectPath);
    expect.soft({ status: project.status, text: JSON.stringify(project.body).includes(marker) }).toEqual({ status: 200, text: false });
    const listed = (await call("GET", "/api/bots")).body.groups.find((group: any) => group.id === id);
    expect.soft({ goal: listed.channelProject.goal, bulletin: listed.bulletin }).toEqual({ goal: "", bulletin: "" });

    const sent = await call("POST", `/api/groups/${id}/messages`, { threadId, text: "Read the current inventory", sendId: "inventory-after-forget" });
    expect(sent.status).toBe(202);
    await expect.poll(async () => (await call("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages
      .some((line: any) => line.text === "Inventory received."), { timeout: 15_000 }).toBe(true);
    const turn = readFileSync(core.fixtureDumpLogPath, "utf8");
    expect.soft({ sent: turn.includes("Read the current inventory"), oldRules: turn.includes(marker) }).toEqual({ sent: true, oldRules: false });

    const other = (await call("GET", unrelatedPath)).body;
    // r4 §7.1 withholds even unrelated old blocks without provenance. Fresh owner text still works.
    expect.soft({ title: other.goal?.title, rules: other.brief?.rules }).toEqual({ title: undefined, rules: undefined });
    const changed = await call("PATCH", `${unrelatedPath}/brief`, { expectedVersion: beforeForget.brief.version, rules: "Check the totals" });
    expect.soft({ status: changed.status, summary: changed.body.brief?.summary, rules: changed.body.brief?.rules }).toEqual({ status: 200, summary: "", rules: "Check the totals" });
    const start = await call("PATCH", `${unrelatedPath}/goals/${beforeForget.goal.id}`, { action: "start", expectedRevision: beforeForget.goal.revision });
    expect.soft({status: start.status, hidden: !JSON.stringify(start.body).includes("Review the supplier invoices")}).toEqual({status: 409, hidden: true});

    const ended = await call("PATCH", `/api/groups/${id}`, { channelProject: null });
    expect.soft({ status: ended.status, bulletin: ended.body.group?.bulletin }).toEqual({ status: 200, bulletin: "" });

    const made = await make("fresh-inventory-after-forget", "Count new stock");
    expect(made.status).toBe(200);
    const read = await call("GET", `/api/groups/${made.body.group.id}/project`);
    expect({ status: read.status, goal: read.body.goal?.title, summary: read.body.brief?.summary })
      .toEqual({ status: 200, goal: "Count new stock", summary: "Count new stock" });
  } finally { await core.close(); }
}, 90_000);

it("W-P10E-OLDENTRY: stale proposal and Start now cannot start old project machinery", async () => {
  const members = await leadAndMember("RetireCreate");
  const proposal = await api("POST", "/api/projects/proposal", { purpose: "Draft an inventory" });
  expect.soft(proposal.status).toBe(404);

  const created = await api("POST", "/api/projects", {
    clientId: "retire-start-now", purpose: "Draft an inventory", mode: "goal", members, leadBotId: members[0],
    goal: { title: "Check stock" }, startGoal: true,
  });
  expect(created.status).toBe(200);
  const id = created.body.group.id as string;
  const goal = (await api("GET", `/api/groups/${id}/project`)).body.goal;
  expect.soft({ state: goal.state, reason: created.body.startReason, wakes: rows("SELECT id FROM room_requests WHERE group_id=? AND verb='wake'", id).length })
    .toEqual({ state: "draft", reason: "Boards were replaced by threads in this version", wakes: 0 });
}, 60_000);

it.each([
  { name: "start", initial: "todo", body: { action: "start" } },
  { name: "start by moving", initial: "todo", body: { action: "move", toState: "doing" } },
  { name: "send back", initial: "review", body: { action: "move", toState: "todo" } },
  { name: "retry", initial: "failed", body: { action: "retry" } },
  { name: "retry by moving", initial: "failed", body: { action: "reorder", toState: "todo" } },
  { name: "reassign", initial: "todo", body: { action: "reassign" } },
])("W-P04D-CARD: $name from a stale Board is refused before writing", async ({ name, initial, body }) => {
  const { ids, groupId } = await projectWithTask(`RetireCard${name.replaceAll(" ", "")}`);
  const board = `/api/groups/${groupId}/board`;
  const created = await api("POST", `${board}/cards`, { clientId: "retired-card-fixture", title: "Old card", assigneeBotId: ids[1], writes: false });
  expect(created.status).toBe(200);
  const card = created.body.card;
  seedDb(db => db.prepare("UPDATE project_work_items SET state=? WHERE id=?").run(initial, card.id));
  const result = await api("PATCH", `${board}/cards/${card.id}`, { ...body, expectedRevision: card.revision, ...(name === "reassign" ? { assigneeBotId: ids[0] } : {}) });
  const retained = ((await api("GET", board)).body.cards as any[]).find(entry => entry.id === card.id);
  const requests = rows("SELECT verb,state FROM room_requests WHERE work_item_id=?", card.id);
  expect({ status: result.status, reason: result.body?.reason, state: retained.state, revision: retained.revision, requests })
    .toEqual({ status: 409, reason: "Boards were replaced by threads in this version", state: initial, revision: card.revision, requests: [] });
}, 60_000);

it.each(["assign", "review", "wake", "routine"] as const)("W-P04D-DISPATCH: a late queued %s on a project with its board off", async (verb) => {
  const { ids, groupId, main } = await projectWithTask(`RetireQueue${verb}`);
  // Chat projects created before 1.0.28 had the board off. Only card runs and their wakes wait for it.
  const project = `/api/groups/${groupId}/project`;
  const { settings } = (await api("GET", project)).body;
  expect(settings.parts.board).toBe(true);
  expect(await api("PATCH", `${project}/settings`, { expectedRevision: settings.revision, parts: { board: false } }))
    .toMatchObject({ status: 200, body: { settings: { parts: { board: false } } } });
  const created = await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "retired-queue-fixture", title: "Queued old work", assigneeBotId: ids[1], writes: false });
  expect(created.status).toBe(200);
  const card = created.body.card;
  const id = `fixture-live-${verb}-${groupId}`;
  seedDb(db => {
    if (verb === "review" || verb === "wake") db.prepare("UPDATE project_work_items SET state='review',generation=1,review_request_id=? WHERE id=?").run(id, card.id);
    db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
      admission_key,state,created_at,card_generation,attempt) VALUES(?,?,?,?,?,'owner',?,'desktop',?,'owner',0,0,?,'queued',?,1,?)`)
      .run(id, id, groupId, card.id, verb, ids[1], main, id, Date.now(), card.attempt);
  });
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "Owner message still runs", responderId: ids[0], threadId: main, sendId: `retire-${verb}-owner` });
  expect(sent.status).toBe(202);
  expect((await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "retire-pump-fixture", title: "Wake the dispatcher" })).status).toBe(200);
  const request = () => rows("SELECT state,outcome_note AS reason,dispatched_at IS NOT NULL AS ran,refusal FROM room_requests WHERE id=?", id)[0];
  for (let attempt = 0; attempt < 40 && request()?.state === "queued" && !request()?.refusal; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (verb === "routine") expect(request()).toEqual({ state: "cancelled", reason: "project-update-1026", ran: 0, refusal: null });
  else if (verb === "review") await expect.poll(() => request(), { timeout: 20_000 }).toMatchObject({ ran: 1, reason: null });
  else expect(request()).toEqual({ state: "queued", reason: null, ran: 0, refusal: "project_paused" });
  await expect.poll(async () => {
    const messages = (await api("GET", `/api/threads/${main}/messages?limit=100`)).body.messages as Array<{ text?: string; role: string; kind: string; from?: { botId: string } }>;
    const owner = messages.findIndex(line => line.role === "user" && line.text === "Owner message still runs");
    return owner !== -1 && messages.slice(owner + 1).some(line => line.from?.botId === ids[0] && line.kind === "text");
  }, { timeout: 15_000 }).toBe(true);
}, 90_000);

it("W-P04D-ROUTINE: an ongoing project's scheduled work goes to its thread with no card", async () => {
  const members = await leadAndMember("OngoingRoutine");
  const made = await api("POST", "/api/projects", { clientId: "ongoing-routine", purpose: "Routine notes", mode: "ongoing", members, leadBotId: members[0] });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, main = made.body.group.threadId as string;
  const routine = await api("POST", "/api/routines", { botId: members[0], name: "Inventory", prompt: "Write the remaining inventory", target: "room-goal", groupId, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(routine.status).toBe(201);
  expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBe(201);
  const requests = () => rows("SELECT target_thread_id AS thread, work_item_id AS card, state FROM room_requests WHERE group_id=? AND verb='routine'", groupId);
  for (let turn = 0; turn < 60 && !["done", "cancelled", "failed"].includes(requests()[0]?.state); turn++) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const project = (await api("GET", `/api/groups/${groupId}/board`)).body;
  expect.soft({ requests: requests(), cards: project.cards.length }).toEqual({ requests: [{ thread: main, card: null, state: "done" }], cards: 0 });
  const messages = (await api("GET", `/api/threads/${main}/messages?limit=100`)).body.messages as Array<{ text?: string; role: string; kind: string; from?: { botId: string } }>;
  const prompt = messages.findIndex(line => line.role === "user" && line.text?.includes("Write the remaining inventory"));
  expect({ sent: prompt !== -1, replied: prompt !== -1 && messages.slice(prompt + 1).some(line => line.from?.botId === members[0] && line.kind === "text") })
    .toEqual({ sent: true, replied: true });
}, 60_000);

it.each([
  { action: "approve_plan", state: "awaiting_plan_ok" },
  { action: "send_back", state: "awaiting_signoff" },
])("W-P04D-GOAL: $action leaves the old goal and its card queue alone", async ({ action, state }) => {
  const members = await leadAndMember(`RetiredGoal${state}`);
  const made = await api("POST", "/api/projects", {
    clientId: `retired-goal-${state}`, purpose: "Draft an inventory", mode: "goal", members, leadBotId: members[0],
    goal: { title: "Check stock" },
  });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, threadId = made.body.group.threadId as string;
  const goal = (await api("GET", `/api/groups/${groupId}/project`)).body.goal;
  const madeCard = await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "old-goal-card", title: "Old card", assigneeBotId: members[1], goalId: goal.id });
  expect(madeCard.status).toBe(200);
  const card = madeCard.body.card;
  seedDb(db => {
    db.prepare("UPDATE project_goals SET state=? WHERE id=?").run(state, goal.id);
    db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,project_goal_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
        admission_key,state,created_at,card_generation,attempt) VALUES(?,?,?,?,?,'assign','owner',?,'desktop',?,'owner',0,0,?,'cancelled',?,1,?)`)
      .run(`old-${groupId}`, `old-${groupId}`, groupId, card.id, goal.id, members[1], threadId, `old-${groupId}`, Date.now(), card.attempt);
  });
  const result = await api("PATCH", `/api/groups/${groupId}/project/goals/${goal.id}`, { action, note: "Count the rest", expectedRevision: goal.revision });
  expect({ status: result.status, reason: result.body?.reason, goal: rows("SELECT state,revision FROM project_goals WHERE id=?", goal.id), requests: rows("SELECT verb,state FROM room_requests WHERE group_id=?", groupId), cards: rows("SELECT id FROM project_work_items WHERE group_id=?", groupId) })
    .toEqual({ status: 409, reason: "Boards were replaced by threads in this version", goal: [{ state, revision: goal.revision }], requests: [{ verb: "assign", state: "cancelled" }], cards: [{ id: card.id }] });
}, 60_000);

it("W-P04D-LEAD: live project tools cannot queue assignments, reviews or new card attempts", async () => {
  const members = await leadAndMember("RetiredTools");
  const made = await api("POST", "/api/projects", {
    clientId: "retired-tool-project", purpose: "Plan an inventory", mode: "goal", members, leadBotId: members[0],
    goal: { title: "Check stock" },
  });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  const goal = (await api("GET", `/api/groups/${id}/project`)).body.goal;
  seedDb(db => db.prepare("UPDATE project_goals SET state='working' WHERE id=?").run(goal.id));
  const targets = [
    { tool: "review-assign", state: "review", input: { reviewer: members[0] } },
    { tool: "card-manage", state: "todo", input: { action: "reassign", assigneeBotId: members[0] } },
    { tool: "card-manage", state: "failed", input: { action: "retry" } },
    { tool: "card-manage", state: "review", input: { action: "send_back" } },
  ];
  const cards = [];
  for (const [index, target] of targets.entries()) {
    const madeCard = await api("POST", `/api/groups/${id}/board/cards`, { clientId: `retired-tool-card-${index}`, title: `Earlier work ${index}`, assigneeBotId: members[1], goalId: goal.id });
    expect(madeCard.status).toBe(200);
    const cardId = madeCard.body.card.id as string;
    seedDb(db => db.prepare("UPDATE project_work_items SET state=? WHERE id=?").run(target.state, cardId));
    cards.push({ ...target, cardId });
  }
  expect((await api("POST", `/api/groups/${id}/messages`, {
    threadId, responderId: members[0], text: "Hold the retired tool turn", sendId: "retired-tool-owner-send",
  })).status).toBe(202);
  const credentials = () => {
    try {
      return readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
        .find(entry => JSON.stringify(entry.prompt).includes("Hold the retired tool turn"))?.credFile?.content?.agents?.MURAGE_COMMS_TOKEN as string | undefined;
    } catch { return undefined; }
  };
  await expect.poll(() => typeof credentials(), { timeout: 15_000 }).toBe("string");
  const token = credentials();
  const useTool = async (tool: string, input: unknown) => {
    const result = await fetch(`${fixture.info.url}/api/internal/project/${tool}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ fromBotId: members[0], fromThreadId: threadId, ...input as object }),
    });
    const body = await result.json() as { reason?: string };
    return { status: result.status, reason: body.reason };
  };
  const expected = { status: 409, reason: "Boards were replaced by threads in this version" };
  try {
    expect.soft(await useTool("assign", { cards: [{ key: "new-card", title: "Warehouse inventory", assignee: members[1], description: "Count crates" }] })).toEqual(expected);
    for (const { tool, input, cardId } of cards) {
      expect.soft(await useTool(tool, { cardId, ...input })).toEqual(expected);
    }
    expect.soft(rows("SELECT verb,state FROM room_requests WHERE group_id=? AND verb IN ('assign','review')", id)).toEqual([]);
    const staleTitle = "Words no longer kept";
    for (const tool of ["accept", "card-manage"]) {
      const made = await api("POST", `/api/groups/${id}/board/cards`, { clientId: `legacy-stale-${tool}`, title: staleTitle, assigneeBotId: members[1], goalId: goal.id });
      expect(made.status).toBe(200);
      const cardId = made.body.card.id as string;
      const state = tool === "accept" ? "review" : "todo";
      seedDb(db => {
        db.prepare("UPDATE project_work_items SET state=?,stale=1,created_by='server' WHERE id=?").run(state, cardId);
        if (tool !== "accept") return;
        const legacyReview = `legacy-accepted-${cardId}`;
        db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
          admission_key,state,created_at,target_thread_id,finished_at,card_generation,outcome_note) VALUES(?,?,?,?,'review','murage',?,'server',?,'owner',0,0,?,'done',?,?,?,0,'pass')`)
          .run(legacyReview, legacyReview, id, cardId, members[0], threadId, legacyReview, Date.now() - 3, threadId, Date.now() - 1);
      });
      const result = await fetch(`${fixture.info.url}/api/internal/project/${tool}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ fromBotId: members[0], fromThreadId: threadId, cardId, ...(tool === "card-manage" ? { action: "cancel" } : {}) }),
      });
      const body = await result.json() as { reason?: string };
      expect.soft({ status: result.status, reason: body.reason, stale: JSON.stringify(body).includes(staleTitle), state: rows("SELECT state FROM project_work_items WHERE id=?", cardId)[0]?.state })
        .toEqual({ status: 409, reason: "The text of this card was forgotten with its source", stale: false, state });
    }
  } finally { writeFileSync(join(fixture.info.dataDir, "release-retired-tool"), ""); }
}, 90_000);


it.each(["assign", "review"])("W-P04D-ENVELOPE: a lead's %s envelope cannot create card work", async status => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === `legacy-${status}`);
  const member = (await api("POST", "/api/bots", { name: "RetiredEnvelopeWorker", modelSelection: { instanceId: "verification", model } })).body.bot;
  const lead = (await api("POST", "/api/bots", { name: "RetiredEnvelopeLead", modelSelection: { instanceId: instance.instanceId, model: instance.models.options[0].id } })).body.bot;
  await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: `retired-envelope-${status}`, purpose: "Count invoices", mode: "goal", members: [lead.id, member.id], leadBotId: lead.id, goal: { title: "Count invoices" } });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  const goal = (await api("GET", `/api/groups/${id}/project`)).body.goal;
  const payload = status === "assign"
    ? { v: 2, status, cards: [{ key: "old-work", title: "Count the invoices", assignee: member.id, writes: false }] }
    : { v: 2, status, card: "fixture-card-for-review", reviewer: lead.id };
  await fixture.stop();
  const file = join(fixture.info.dataDir, "config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  const configured = cfg.instances[instance.instanceId];
  configured.environment = { ...configured.environment,
    FAKE_CLAUDE_SCRIPT: JSON.stringify([[["text", `The thread reply.\n<murage-goal>${JSON.stringify(payload)}</murage-goal>`]]]),
  };
  writeFileSync(file, JSON.stringify(cfg));
  await restartFixture();
  if (status === "review") {
    const card = (await api("POST", `/api/groups/${id}/board/cards`, { clientId: "legacy-envelope-review-card", title: "Verify the invoices", goalId: goal.id, assigneeBotId: member.id })).body.card;
    seedDb(db => db.prepare("UPDATE project_work_items SET id='fixture-card-for-review', state='review' WHERE id=?").run(card.id));
  }
  seedDb(db => db.prepare("UPDATE project_goals SET state='working' WHERE id=?").run(goal.id));
  expect((await api("POST", `/api/groups/${id}/messages`, { threadId, responderId: lead.id, text: "Check the invoice count", sendId: `retired-envelope-owner-${status}` })).status).toBe(202);
  const settled = () => rows("SELECT verb,state,outcome_note FROM room_requests WHERE group_id=? AND to_bot_id=?", id, lead.id);
  await expect.poll(() => settled().some(request => request.verb === "room_turn" && request.state === "done"), { timeout: 15_000 }).toBe(true);
  const posted = ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? [])
    .map((line: any) => line.text || line.tool?.name || "");
  expect(posted.join("\n"), JSON.stringify(settled())).toContain("The thread reply.");
  expect.soft(rows("SELECT verb,state FROM room_requests WHERE group_id=? AND verb IN ('assign','review')", id)).toEqual([]);
  expect(posted.join("\n")).toContain("Boards were replaced by threads in this version");
}, 75_000);

it("W-P04D-OWED: a finished legacy result waits through boot and is delivered once on Resume", async () => {
  const { ids, groupId, main, b } = await projectWithTask("RetiredOwed");
  const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "retired-owed-card", title: "Count invoices", assigneeBotId: ids[1], writes: false })).body.card;
  const direct = (await api("POST", `/api/bots/${ids[1]}/tasks`, { title: "Earlier desk" })).body.task;
  const desk = direct.threadId as string, request = `retired-owed-request-${groupId}`;
  const sent = await api("POST", `/api/bots/${ids[1]}/messages`, { threadId: desk, text: "Count the invoices", sendId: "retired-owed-desk-send" });
  expect(sent.status).toBe(202);
  const answer = async () => (await api("GET", `/api/threads/${desk}/messages?limit=50`)).body.messages.find((line: any) => line.role === "bot" && line.kind === "text" && line.text);
  await expect.poll(async () => Boolean(await answer()), { timeout: 15_000 }).toBe(true);
  const { id: result, text: reply } = await answer();
  const paused = await api("POST", `/api/groups/${groupId}/project/control/pause`, {});
  expect(paused.status).toBe(200);
  await fixture.stop();
  const file = join(fixture.info.dataDir, "bots.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const worker = (Array.isArray(saved) ? saved : saved.bots).find((bot: any) => bot.id === ids[1]);
  worker.tasks.find((task: any) => task.threadId === desk).channelProjectDesk = { groupId };
  writeFileSync(file, JSON.stringify(saved));
  seedDb(db => {
    db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
      admission_key,state,created_at,target_thread_id,finished_at,card_generation,result_message_id) VALUES(?,?,?,?,'assign','owner',?,'desktop',?,'owner',0,0,?,'done',?,?,?,1,?)`)
      .run(request, request, groupId, card.id, ids[1], main, request, Date.now() - 3, desk, Date.now() - 1, result);
    db.prepare("UPDATE project_work_items SET state='done',generation=1,request_id=?,desk_thread_id=?,result_message_id=? WHERE id=?").run(request, desk, result, card.id);
    db.prepare("INSERT INTO project_card_delivery_owed(request_id,created_at) VALUES(?,?)").run(request, Date.now());
    db.exec("CREATE TABLE IF NOT EXISTS restore_holds (kind TEXT NOT NULL, row_id TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY (kind, row_id))");
    db.prepare("INSERT INTO restore_holds VALUES ('card_delivery',?,'fixture-restore')").run(request);
  });
  await restartFixture();
  const owes = () => rows("SELECT request_id FROM project_card_delivery_owed WHERE request_id=?", request).length;
  const resultOn = async (thread: string) => (await linesOf(thread)).filter(line => line === reply);
  // Resume sweeps all rooms, but only releases the selected room's holds.
  const other = await projectWithTask("OtherOwed");
  expect((await api("POST", `/api/groups/${other.groupId}/project/control/pause`, {})).status).toBe(200);
  expect((await api("POST", `/api/groups/${other.groupId}/project/control/resume`, {})).status).toBe(200);
  expect({ owed: owes(), lines: await resultOn(main) }).toEqual({ owed: 1, lines: [] });
  const resumed = await api("POST", `/api/groups/${groupId}/project/control/resume`, {});
  expect(resumed.status).toBe(200);
  expect(owes()).toBe(0);
  await restartFixture();
  const visible = (await api("GET", `/api/threads/${main}/messages?limit=50`)).body.messages;
  expect({ main: await resultOn(main), other: await resultOn(b), results: visible.filter((message: any) => message.murage?.kind === "result").length })
    .toEqual({ main: [reply], other: [], results: 1 });
}, 90_000);

async function restartAfterForget(core: VerificationServer, boot: string, bot: string, marker: string) {
  if (boot === "upgrade-owed") {
    await core.stop();
    const db = new DatabaseSync(join(core.info.dataDir, "messages.db"));
    try {
      // A prior build committed the words and still owes the notebook pass.
      db.exec("DROP TABLE IF EXISTS project_forget_clock");
      const { forgetRows, initializeForgetTables, noteForgottenPhrases, putOwed } = await import("./memory/forgotten-phrases.ts");
      initializeForgetTables(db);
      noteForgottenPhrases(db, bot, [marker]);
      for (const row of db.prepare(`SELECT bot_id,digest,units FROM ${forgetRows(db, "forgotten_phrases")}`).all() as Array<{ bot_id: string; digest: string; units: number }>) putOwed(db, row.bot_id, row.digest, row.units);
      expect(db.prepare(`SELECT 1 FROM ${forgetRows(db, "forget_owed")} WHERE bot_id<>''`).get()).toBeTruthy();
    } finally { db.close(); }
  }
  await core.restart();
}

it.each(["room", "project"] as const)("W-P10E-RECORD-%s: a forgotten record hides older briefs immediately and at upgrade", async kind => {
  const marker = "Retired supplier volumes";
  const members = await leadAndMember("Record" + kind);
  const make = async (label: string, summary: string) => {
    const created = await api("POST", "/api/projects", { clientId: `legacy-record-${kind}-${label}`, purpose: label, mode: "goal", members, leadBotId: members[0], goal: { title: label }, brief: { summary, doneMeans: "", rules: "" } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    return created.body.group.id as string;
  };
  const id = await make("Inventory", marker), other = await make("Invoices", "Kept invoices");
  const read = async (group: string) => (await api("GET", `/api/groups/${group}/project`)).body.brief?.summary;
  expect([await read(id), await read(other)]).toEqual([marker, "Kept invoices"]);
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  const scope = "prior-scope-" + id, record = "prior-record-" + id;
  seedDb(db => {
    db.prepare("INSERT INTO memory_scopes VALUES(?,?,?,'[]',1)").run(scope, kind, kind === "room" ? id : fixture.info.dataDir);
    if (kind === "project") db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'room',?,1,'granted','{}')").run("prior-binding-" + id, scope, id);
    db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)").run(record, scope, marker, Date.now(), Date.now());
  });
  const result = await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect.soft([await read(id), await read(other)]).toEqual([undefined, undefined]);
  await fixture.stop();
  seedDb(db => db.exec("DROP TABLE IF EXISTS project_forget_clock"));
  await restartFixture();
  expect([await read(id), await read(other)]).toEqual([undefined, undefined]);
}, 90_000);

async function checkQuotedNote(
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: any }>,
  make: (id: string, text: string) => Promise<{ status: number; body: any }>,
) {
  const marker = 'Project "Orchid"';
  const made = await make("quoted-note", "Inventory"), other = await make("other-note", "Invoices");
  const path = `/api/groups/${made.body.group.id}/project`;
  const current = (await call("GET", path)).body;
  const note = await call("PATCH", path + "/brief", { expectedVersion: current.brief.version, whereWorkIs: [{ text: marker, by: "owner", at: Date.now() }] });
  expect(note.status).toBe(200);
  const read = async () => (await call("GET", path)).body.brief?.whereWorkIs?.[0]?.text;
  expect(await read()).toBe(marker);
  const board = `/api/groups/${made.body.group.id}/board`;
  for (const [clientId, title] of [["forgotten-quoted", marker], ["retained-card", "Keep this card"]]) {
    expect((await call("POST", board + "/cards", { clientId, title })).status).toBe(200);
  }
  const titles = async () => (await call("GET", board)).body.cards.map((card: any) => card.title).sort();
  expect(await titles()).toEqual(["Keep this card", marker]);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "project-quoted-")));
  try {
    expect((await call("PUT", path + "/work-roots", { expectedRevision: current.settings.revision, roots: [{ path: folder }] })).status).toBe(200);
    const write = () => call("POST", path + "/export-brief", { workRootIndex: 0 });
    expect((await write()).status).toBe(200);
    const file = join(folder, readdirSync(folder)[0]);
    expect(readFileSync(file, "utf8")).toContain(marker);
    unlinkSync(file);
    const forgot = await call("POST", "/api/memory/action", { action: "notes-forget", phrase: marker, idempotencyKey: `${Date.now()}-quoted-forget` });
    expect(forgot.status).toBe(200);
    const visible = await read(), exported = await write();
    const kept = (await call("GET", `/api/groups/${other.body.group.id}/project`)).body.brief?.summary;
    expect.soft({ visible, status: exported.status, files: readdirSync(folder), kept })
      .toEqual({ visible: undefined, status: 409, files: [], kept: undefined });
    expect(await titles()).toEqual(["Keep this card", "The text of this card was forgotten with its source"]);
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

it.each(["pause", "resume"])("W-P10E-CONTROL-%s: Forget hides a stopped goal's note but keeps the control state", async action => {
  const members = await leadAndMember("Control" + action);
  const made = await api("POST", "/api/projects", {
    clientId: "control-forget-" + action, purpose: "Inventory", mode: "goal", goal: { title: "Count stock" }, members, leadBotId: members[0],
  });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  const path = `/api/groups/${id}/project`;
  const note = "Retired supplier schedule for " + action;
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  const sent = await api("POST", `/api/groups/${id}/messages`, { threadId, text: note, sendId: "control-source-" + action });
  expect(sent.status).toBe(202);
  const thread = await api("GET", `/api/threads/${threadId}/messages?limit=100`);
  const source = thread.body.messages.find((line: any) => line.role === "user" && line.text === note);
  expect(source?.id).toBeTruthy();
  const goal = (await api("GET", path)).body.goal;
  // MAIN :31925: Stop is a retired goal write. A goal 1.0.25 stopped with the owner's note is still stored, so the privacy promise is kept
  // on that row: seeded as 1.0.25's Stop left it (state stopped, the note as its reason).
  await goalWriteRefused(id, goal.id, { action: "stop", expectedRevision: goal.revision, note });
  seedDb(db => db.prepare("UPDATE project_goals SET state='stopped', state_reason=? WHERE id=?").run(note, goal.id));
  const control = () => api("POST", `${path}/control/${action}`, {});
  const before = await control();
  const forgotten = await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${threadId}:${source.id}` });
  expect(forgotten.status).toBe(200);
  await api("POST", path + (action === "pause" ? "/control/resume" : "/control/pause"), {});
  const after = await control();
  expect({ before: before.body.goal, status: after.status, state: after.body.settings?.runState, goal: after.body.goal, leaked: JSON.stringify(after.body).includes(note) })
    .toEqual({ before: { id: goal.id, state: "stopped", stateReason: note }, status: 200, state: action === "pause" ? "paused" : "running", goal: { id: goal.id, state: "stopped", stateReason: null }, leaked: false });
}, 90_000);

// Ended with goals (MAIN :31925, :32087): "the held review wake runs on Resume". The goal 1.0.25 left paused is retired: Resume and a new lead
// leave it as it was and its held review wake never runs, so its criteria (forgotten or not) reach no prompt.
it.each(["resume", "lead"])("W-P10E-REVIEW-%s: a retired goal's held review wake never runs and its criteria reach no prompt", async trigger => {
  const members = await leadAndMember("HeldReview" + trigger);
  const marker = "Retain the original inventory totals for " + trigger;
  const review = async (forget: boolean) => {
    const key = trigger + "-" + forget;
    const made = await api("POST", "/api/projects", {
      clientId: "held-review-" + key, purpose: "Inventory", mode: "goal", members: [members[0]], leadBotId: trigger === "lead" ? null : members[0],
      goal: { title: "Check stock", criteria: [marker] },
    });
    expect(made.status).toBe(200);
    const { id, threadId } = made.body.group;
    const path = `/api/groups/${id}/project`;
    const goal = (await api("GET", path)).body.goal;
    const card = (await api("POST", `/api/groups/${id}/board/cards`, {
      clientId: "held-card-" + key, title: "Review the counts", goalId: goal.id, assigneeBotId: members[0],
    })).body.card;
    // The old dispatcher finished the owner's card while there was no lead to wake.
    const run = "held-run-" + id;
    seedDb(db => {
      db.prepare("UPDATE project_goals SET state='paused' WHERE id=?").run(goal.id);
      db.prepare("UPDATE project_work_items SET state='review', generation=1, request_id=? WHERE id=?").run(run, card.id);
      db.prepare(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,project_goal_id,card_generation,verb,from_kind,to_bot_id,origin,root_thread_id,
        audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at,finished_at)
        VALUES(?,?,?,?,?,1,'assign','owner',?,'desktop',?,'owner',0,0,?,'done',?,?)`)
        .run(run, run, id, card.id, goal.id, members[0], threadId, run, Date.now() - 2, Date.now() - 1);
    });
    if (forget) {
      expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
      const chat = (await api("POST", `/api/bots/${members[1]}/tasks`, { title: "Inventory reference" })).body.task.threadId;
      const sent = await api("POST", `/api/bots/${members[1]}/messages`, { threadId: chat, text: marker, sendId: "review-source-" + trigger });
      expect(sent.status).toBe(202);
      const thread = await api("GET", `/api/threads/${chat}/messages?limit=100`);
      const source = thread.body.messages.find((line: any) => line.role === "user" && line.text === marker);
      const forgotten = await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${chat}:${source.id}` });
      expect(forgotten.status).toBe(200);
    }
    if (trigger === "lead") {
      const expectedRevision = (await api("GET", path)).body.settings.revision;
      expect((await api("PATCH", path + "/settings", { expectedRevision, leadBotId: members[0] })).status).toBe(200);
    }
    const kept = { ...rows("SELECT state, revision FROM project_goals WHERE id=?", goal.id)[0] };
    const resumed = await api("POST", path + "/control/resume", {});
    expect(resumed.body.settings).toMatchObject({ runState: "running" });
    // Resume cancels the retired goal's queued wake in its own transaction (project-updates.ts cancelRetiredGoalWork), so the row is read
    // as soon as Resume answers: the wake the new lead queued is cancelled, and Resume by itself queues none (a retired goal never resumes)
    const wakes = rows("SELECT state FROM room_requests WHERE parent_id=? AND verb='wake'", run).map((row: any) => row.state);
    expect({ goal: { ...rows("SELECT state, revision FROM project_goals WHERE id=?", goal.id)[0] }, wakes })
      .toEqual({ goal: { state: "paused", revision: kept.revision }, wakes: trigger === "lead" ? ["cancelled"] : [] });
    // no dump file yet = the fake engine has had no turn at all, so no prompt
    const dump = existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trim() : "";
    const prompts = dump ? dump.split("\n").map(line => JSON.stringify(JSON.parse(line).prompt)) : [];
    const reviews = prompts.filter(text => text.includes(card.id) && text.includes("waiting for review"));
    return { delivered: reviews.length, criteria: reviews.some(text => text.includes(marker)) };
  };
  expect([await review(false), await review(true)]).toEqual([{ delivered: 0, criteria: false }, { delivered: 0, criteria: false }]);
}, 90_000);

// Ended with goals (MAIN :31925, :32087): "Resume refuses done without republishing forgotten criteria". The goal's Start is refused, so no
// goal runs to a sign-off; Resume leaves the draft goal as it was. Forgotten words in retained project reads stay checked by W-P10E-FORGET.
it.each(["Not met", "Evidence needed"])("W-P10E-SIGNOFF-%s: the goal's Start is refused and Resume leaves the goal as it was", async blocker => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "signoff");
  const lead = (await api("POST", "/api/bots", { name: "StockLead", modelSelection: { instanceId: instance.instanceId, model: instance.models.options[0].id } })).body.bot;
  await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
  const key = `signoff-${blocker === "Not met" ? "unmet" : "evidence"}`;
  const made = await api("POST", "/api/projects", {
    clientId: key, purpose: "Inventory", mode: "goal", members: [lead.id], leadBotId: lead.id, goal: { title: "Check stock", criteria: ["Check the supplier ledger " + key] },
  });
  expect(made.status).toBe(200);
  const { id } = made.body.group;
  const project = `/api/groups/${id}/project`;
  const goal = (await api("GET", project)).body.goal;
  await goalWriteRefused(id, goal.id, { action: "start", expectedRevision: goal.revision });
  const kept = { ...rows("SELECT state, revision FROM project_goals WHERE id=?", goal.id)[0] };
  expect((await api("POST", project + "/control/pause", {})).status).toBe(200);
  const resume = await api("POST", project + "/control/resume", {});
  expect({ status: resume.status, goal: { ...rows("SELECT state, revision FROM project_goals WHERE id=?", goal.id)[0] }, wakes: rows("SELECT id FROM room_requests WHERE group_id=? AND to_bot_id=?", id, lead.id).length })
    .toEqual({ status: 200, goal: kept, wakes: 0 });
}, 120_000);

it("W-P04-ARCHIVE-RETRY: a stale Retry stays cancelled through Reopen until the owner retries again", async () => {
  const { ids, groupId, b } = await projectWithTask("Retry");
  const group = `/api/groups/${groupId}`;
  const send = (text: string, sendId: string) => api("POST", group + "/messages", { text, threadId: b, responderId: ids[0], sendId });
  const gate = join(fixture.info.dataDir, "release-retired-tool");
  const text = "Keep this queued until requested";
  const entered = join(fixture.info.dataDir, "retired-tool-entered");
  rmSync(entered, { force: true });
  rmSync(gate, { force: true });
  try {
    expect((await send("Hold the retired tool turn for archive", "archive-retry-hold-send")).status).toBe(202);
    const running = () => rows("SELECT id FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='running'", groupId)[0]?.id;
    await expect.poll(() => running() && existsSync(entered), { timeout: 15_000 }).toBeTruthy();
    const turn = running();
    const queued = await send(text, "archive-retry-queued-send");
    expect(queued.body.queued).toBe(true);
    const wake = await api("POST", group + "/project/control/redirect", { threadId: b, text: "Check stock", clientId: "archive-redirect" });
    expect(wake.status).toBe(200);
    const closed = await api("POST", group + "/project/close", {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect((await api("GET", group + "/project")).body.lifecycle).toBe("closed");
    const id = queued.body.queueId;
    expect(rows("SELECT verb,state FROM room_requests WHERE id=?", id)).toEqual([{ verb: "owner_send", state: "cancelled" }]);
    const retry = (request: string) => api("POST", `${group}/requests/${request}/retry`, {});
    const attempts = () => rows("SELECT verb FROM room_requests WHERE group_id=? AND admission_key LIKE 'retry:%'", groupId);
    const stale = [];
    for (const request of [id, turn, wake.body.requestId]) {
      const result = await retry(request);
      stale.push([result.status, result.body.reason]);
    }
    const archived = attempts();
    expect((await api("POST", group + "/project/reopen", {})).status).toBe(200);
    expect({ stale, archived, reopened: attempts(), posted: (await linesOf(b)).includes(text) })
      .toEqual({ stale: Array(3).fill([409, "This project is closed."]), archived: [], reopened: [], posted: false });
    expect((await retry(id)).status).toBe(200);
    expect(attempts()).toEqual([{ verb: "owner_send" }]);
  } finally { writeFileSync(gate, ""); }
}, 60_000);

it("W-P09-ARCHIVE-RETRY: an archived project thread refuses Retry of every verb and a stale targeted Redirect until it is unarchived", async () => {
  const { ids, groupId, b } = await projectWithTask("ThreadRetry");
  const group = `/api/groups/${groupId}`;
  const send = (text: string, sendId: string) => api("POST", group + "/messages", { text, threadId: b, responderId: ids[0], sendId });
  const gate = join(fixture.info.dataDir, "release-retired-tool");
  const text = "Keep this queued for the archived thread";
  const entered = join(fixture.info.dataDir, "retired-tool-entered");
  rmSync(entered, { force: true });
  rmSync(gate, { force: true });
  try {
    expect((await send("Hold the retired tool turn for thread archive", "thread-retry-hold-send")).status).toBe(202);
    const running = () => rows("SELECT id FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='running'", groupId)[0]?.id;
    await expect.poll(() => running() && existsSync(entered), { timeout: 15_000 }).toBeTruthy();
    const turn = running();
    const queued = await send(text, "thread-retry-queued-send");
    expect(queued.body.queued).toBe(true);
    const wake = await api("POST", group + "/project/control/redirect", { threadId: b, text: "Check stock", clientId: "thread-archive-redirect" });
    expect(wake.status).toBe(200);
    // Archive the project, then reopen it, so the queued row is cancelled before the thread is marked
    const closed = await api("POST", group + "/project/close", {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const id = queued.body.queueId;
    expect(rows("SELECT verb,state FROM room_requests WHERE id=?", id)).toEqual([{ verb: "owner_send", state: "cancelled" }]);
    expect((await api("POST", group + "/project/reopen", {})).status).toBe(200);
    writeFileSync(gate, "");
    await expect.poll(async () => (await api("PATCH", `${group}/tasks/${b}`, { archived: true })).status, { timeout: 15_000 }).toBe(200);
    const retry = (request: string) => api("POST", `${group}/requests/${request}/retry`, {});
    const attempts = () => rows("SELECT verb FROM room_requests WHERE group_id=? AND admission_key LIKE 'retry:%'", groupId);
    const staleWakes = () => rows("SELECT id FROM room_requests WHERE group_id=? AND admission_key=?", groupId, `wake:redirect:${groupId}:thread-stale-redirect`);
    const stale = [];
    for (const request of [id, turn, wake.body.requestId]) {
      const result = await retry(request);
      stale.push([result.status, result.body.reason]);
    }
    const redirect = await api("POST", group + "/project/control/redirect", { threadId: b, text: "Check stock again", clientId: "thread-stale-redirect" });
    const refused = (await import("../shared/send-notice.ts")).SEND_NOTICE_ENGLISH.refused;
    expect({ stale, redirect: [redirect.status, redirect.body.reason], attempts: attempts(), wakes: staleWakes(), posted: (await linesOf(b)).includes(text) })
      .toEqual({ stale: Array(3).fill([409, refused]), redirect: [409, refused], attempts: [], wakes: [], posted: false });
    expect((await api("PATCH", `${group}/tasks/${b}`, { archived: false })).status).toBe(200);
    expect((await retry(id)).status).toBe(200);
    expect((await api("POST", group + "/project/control/redirect", { threadId: b, text: "Check stock again", clientId: "thread-stale-redirect" })).status).toBe(200);
    expect(staleWakes()).toHaveLength(1);
    expect(attempts()).toEqual([{ verb: "owner_send" }]);
  } finally { writeFileSync(gate, ""); }
}, 60_000);

it("W-P09-ARCHIVE-QUEUED: a thread owed a lead wake stays open while the lead is busy on Main", async () => {
  const { ids, groupId, main, b } = await projectWithTask("ThreadQueued");
  const group = `/api/groups/${groupId}`;
  const gate = join(fixture.info.dataDir, "release-retired-tool");
  rmSync(gate, { force: true });
  try {
    const held = await api("POST", group + "/messages", { text: "Hold the retired tool turn on Main", threadId: main, responderId: ids[0], sendId: "thread-pending-hold-send" });
    expect(held.status).toBe(202);
    await expect.poll(() => rows("SELECT id FROM room_requests WHERE group_id=? AND verb='room_turn' AND state='running'", groupId), { timeout: 15_000 }).toHaveLength(1);
    const wake = await api("POST", group + "/project/control/redirect", { threadId: b, text: "Keep this wake", clientId: "thread-pending-redirect" });
    expect(wake.status).toBe(200);
    const state = () => rows("SELECT state FROM room_requests WHERE id=?", wake.body.requestId)[0]?.state;
    expect(state()).toBe("queued");
    const result = await api("PATCH", `${group}/tasks/${b}`, { archived: true });
    const read = await api("GET", `${group}/tasks/${b}`);
    expect([result.status, read.body.task.archivedAt, state()]).toEqual([409, undefined, "queued"]);
  } finally { writeFileSync(gate, ""); }
}, 60_000);
