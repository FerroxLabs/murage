// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 projects D5/D10b: a project thread is marked Done or Archived through the real task route; Main never is; an owner message reopens Done.
// Done is read on the wire (index.ts wireDone): the mark is newer than every owner send on the thread, a transcript line or a send still waiting
// in either queue (W5), so the send path writes nothing and a crash after a send commits cannot leave the thread Done.
// W2/W4/W5 assert the whole Done life in one expectation, so base (no Done at all) fails at that behavioural line, not at a setup step.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>, memberId: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const taskOf = async (groupId: string, threadId: string) => (await api("GET", "/api/bots")).body.groups.find((group: any) => group.id === groupId).tasks.find((task: any) => task.threadId === threadId);
beforeAll(async () => {
  // a second engine whose turns hang, so a room can be kept working (W5); a third whose reply waits for a gate file (W5-RUN);
  // a real second-connection write lock that a witness arms after a chosen commit (testing/lock-after-commit.ts, W5-RUN)
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${LOCK_AFTER_COMMIT_SOURCE}
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    cfg.instances.gate={driver:'claudeAgent',displayName:'Gate fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_REPLY_GATE:path.join(process.env.MURAGE_DATA_DIR,'reply-gate'),FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201); memberId = made.body.bot.id;
  await api("PATCH", `/api/bots/${memberId}`, { computer: "off", browser: false, composio: false });
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("W1 Done and Archive are stored on the thread, keep its title, and Main refuses both", async () => {
  const made = await api("POST", "/api/projects", { clientId: "marks-1026", purpose: "Marks", mode: "chat", members: [memberId], leadBotId: memberId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string; const mainId = made.body.group.threadId as string;
  const thread = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Write the outline" }); expect(thread.status).toBe(201);
  const threadId = thread.body.task.threadId as string;
  const done = await api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { done: true });
  expect(done.status).toBe(200);
  expect(done.body.task).toMatchObject({ threadId, title: "Write the outline", doneAt: expect.any(Number) });
  expect(await taskOf(groupId, threadId)).toMatchObject({ title: "Write the outline", doneAt: expect.any(Number) });
  const archived = await api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { archived: true });
  expect(archived.body.task).toMatchObject({ title: "Write the outline", archivedAt: expect.any(Number), doneAt: done.body.task.doneAt });
  expect((await api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { archived: false })).body.task.archivedAt).toBeUndefined();
  for (const mark of [{ done: true }, { archived: true }]) {
    expect(await api("PATCH", `/api/groups/${groupId}/tasks/${mainId}`, mark)).toEqual({ status: 409, body: { error: "Main stays open: it cannot be marked done or archived" } });
  }
  expect(await taskOf(groupId, mainId)).not.toHaveProperty("doneAt");
  expect((await api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { done: "yes" })).status).toBe(400);
});

const isDone = async (groupId: string, threadId: string) => (await taskOf(groupId, threadId)).doneAt !== undefined;
const markDone = (groupId: string, threadId: string) => api("PATCH", `/api/groups/${groupId}/tasks/${threadId}`, { done: true });

it("W2 an owner message on a Done thread reopens it, and it can be marked Done again", async () => {
  const made = await api("POST", "/api/projects", { clientId: "reopen-1026", purpose: "Reopen", mode: "chat", members: [memberId], leadBotId: memberId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Second piece" })).body.task.threadId as string;
  const marked = (await markDone(groupId, threadId)).status;
  const doneAfterMark = await isDone(groupId, threadId);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "one more change please", threadId });
  const doneAfterSend = await isDone(groupId, threadId);
  const doneAfterSendTaskRoute = (await api("GET", `/api/groups/${groupId}/tasks/${threadId}`)).body.task.doneAt !== undefined;
  let remarked = 0;
  for (let i = 0; i < 100 && remarked !== 200; i++) { remarked = (await markDone(groupId, threadId)).status; if (remarked !== 200) await new Promise((r) => setTimeout(r, 100)); }
  expect({ marked, doneAfterMark, sent: sent.status, doneAfterSend, doneAfterSendTaskRoute, remarked, doneAfterRemark: await isDone(groupId, threadId) })
    .toEqual({ marked: 200, doneAfterMark: true, sent: 202, doneAfterSend: false, doneAfterSendTaskRoute: false, remarked: 200, doneAfterRemark: true });
});

it("W3 a project's Main cannot be deleted; another thread still can", async () => {
  const made = await api("POST", "/api/projects", { clientId: "main-keep-1026", purpose: "Keep Main", mode: "chat", members: [memberId], leadBotId: memberId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string; const mainId = made.body.group.threadId as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Disposable" })).body.task.threadId as string;
  expect(await api("DELETE", `/api/groups/${groupId}/tasks/${mainId}`)).toEqual({ status: 409, body: { error: "Main stays open: it cannot be deleted" } });
  expect(await taskOf(groupId, mainId)).toMatchObject({ threadId: mainId });
  expect((await api("DELETE", `/api/groups/${groupId}/tasks/${threadId}`)).status).toBe(200);
});

it("W4 a replayed send of an earlier message does not reopen a thread marked Done after it", async () => {
  const made = await api("POST", "/api/projects", { clientId: "replay-1026", purpose: "Replay", mode: "chat", members: [memberId], leadBotId: memberId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Replayed piece" })).body.task.threadId as string;
  const send = { text: "draft the intro", threadId, sendId: "replay-send-1026-0001" };
  expect((await api("POST", `/api/groups/${groupId}/messages`, send)).status).toBe(202);
  let marked = 0;
  for (let i = 0; i < 100 && marked !== 200; i++) { marked = (await markDone(groupId, threadId)).status; if (marked !== 200) await new Promise((r) => setTimeout(r, 100)); }
  const doneAfterMark = await isDone(groupId, threadId);
  const replayed = (await api("POST", `/api/groups/${groupId}/messages`, send)).status;
  expect({ marked, doneAfterMark, replayed, doneAfterReplay: await isDone(groupId, threadId) }).toEqual({ marked: 200, doneAfterMark: true, replayed: 202, doneAfterReplay: true });
});

// W5: the room is working on the Done thread (a Project Redirect that names the thread woke its lead, whose engine hangs; P01b: an unnamed one goes to Main), so the owner's send waits in a queue
// and is not on the transcript yet: the waiting send alone reopens the thread. RQ = the room request queue (roomsQueue on, the default);
// FQ = the fallback queue (roomsQueue off).
for (const [label, roomsQueue] of [["RQ", true], ["FQ", false]] as const) {
  it(`W5-${label} an owner send that waits in the ${roomsQueue ? "room request" : "fallback"} queue reopens a Done thread`, async () => {
    expect((await api("PATCH", "/api/config", { features: { roomsQueue } })).status).toBe(200);
    const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hold").models.options[0].id;
    const lead = await api("POST", "/api/bots", { name: `Holdlead${label}`, modelSelection: { instanceId: "hold", model } }); expect(lead.status).toBe(201);
    const leadId = lead.body.bot.id as string;
    await api("PATCH", `/api/bots/${leadId}`, { computer: "off", browser: false, composio: false });
    const made = await api("POST", "/api/projects", { clientId: `queued-1026-${label}`, purpose: "Queued", mode: "chat", members: [leadId], leadBotId: leadId }); expect(made.status).toBe(200);
    const groupId = made.body.group.id as string;
    const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Waiting piece" })).body.task.threadId as string;
    const marked = (await markDone(groupId, threadId)).status;
    const words = `redirect holds the room ${label}`;
    expect((await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: `redirect-1026-${label}`, text: words, threadId })).status).toBe(200);
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    await expect.poll(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").includes(words), { timeout: 20000 }).toBe(true);
    const doneWhileWorking = await isDone(groupId, threadId);
    const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "and one more thing", threadId });
    expect({ marked, doneWhileWorking, sent: sent.status, queued: sent.body.queued, doneAfterSend: await isDone(groupId, threadId) })
      .toEqual({ marked: 200, doneWhileWorking: true, sent: 202, queued: true, doneAfterSend: false });
  }, 40000);
}

// W5-RUN: the room frees (the lead's gated reply is released) and the dispatcher takes the queued owner send (room-dispatcher.ts
// markRequestDispatched, state running); a real write lock lands right after that commit, so the send cannot become a line
// (index.ts startOwnerSend: waitOutLock owes the requeue until the lock goes). While it is held the send is running with no line:
// the thread still reads open.
it("W5-RUN an owner send the dispatcher took, held off the transcript by a write lock, keeps a Done thread open", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: true } })).status).toBe(200);
  const dataDir = fixture.info.dataDir;
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "gate").models.options[0].id;
  const lead = await api("POST", "/api/bots", { name: "Gatelead", modelSelection: { instanceId: "gate", model } }); expect(lead.status).toBe(201);
  await api("PATCH", `/api/bots/${lead.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: "running-1026", purpose: "Running", mode: "chat", members: [lead.body.bot.id], leadBotId: lead.body.bot.id }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Running piece" })).body.task.threadId as string;
  const marked = (await markDone(groupId, threadId)).status;
  const words = "redirect holds the room RUN";
  expect((await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: "redirect-1026-RUN", text: words, threadId })).status).toBe(200);
  const dumpFile = join(dataDir, "fake-claude-dump.json");
  await expect.poll(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").includes(words), { timeout: 20000 }).toBe(true);
  const doneWhileWorking = await isDone(groupId, threadId);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "run me once the lock goes", threadId });
  const stateOf = () => {
    const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT state FROM room_requests WHERE id=?").get(sent.body.queueId) as { state: string } | undefined)?.state; } finally { db.close(); }
  };
  armLockAfterCommit(dataDir, "UPDATE room_requests SET state='running'", 0, "w5run");
  await new Promise((r) => setTimeout(r, 300)); // the seam rereads its control file every 20 ms: armed before the room can free
  writeFileSync(join(dataDir, "reply-gate"), "");
  try {
    await expect.poll(() => lockAfterCommitLog(dataDir).includes("taken w5run"), { timeout: 20000 }).toBe(true);
    const stateWhileHeld = stateOf();
    const doneWhileHeld = await isDone(groupId, threadId);
    expect({ marked, doneWhileWorking, sent: sent.status, queued: sent.body.queued, stateWhileHeld, doneWhileHeld })
      .toEqual({ marked: 200, doneWhileWorking: true, sent: 202, queued: true, stateWhileHeld: "running", doneWhileHeld: false });
  } finally { releaseLockAfterCommit(dataDir, "w5run"); }
}, 60000);

it("W6 Archive rejects stale sends on the named and current thread, preserving replay and Reopen", async () => {
  const made = await api("POST", "/api/projects", { clientId: "archived-send-1026", purpose: "Archived send", mode: "chat", members: [memberId], leadBotId: memberId });
  const room = `/api/groups/${made.body.group.id}`;
  const threadId = (await api("POST", `${room}/tasks`, { title: "Archived piece" })).body.task.threadId as string;
  const task = `${room}/tasks/${threadId}`;
  const send = (body: object) => api("POST", `${room}/messages`, body);
  const original = { text: "draft the summary", threadId, sendId: "archived-send-1026-0001" };
  expect((await send(original)).status).toBe(202);
  await expect.poll(async () => (await api("PATCH", task, { archived: true })).status, { timeout: 15000 }).toBe(200);
  expect((await api("POST", task)).body.group.threadId).toBe(threadId);
  const replay = await send(original);
  const stale = { text: "stale explicit", threadId, sendId: "archived-send-1026-0002" };
  const named = await send(stale);
  const implicit = await send({ text: "stale implicit" });
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const recorded = db.prepare(`SELECT text FROM messages WHERE thread_id=? AND text IN (?,?)
      UNION ALL SELECT text FROM owner_sends WHERE thread_id=? AND text IN (?,?)
      UNION ALL SELECT payload_text FROM room_requests WHERE target_thread_id=? AND payload_text IN (?,?)`)
      .all(...Array(3).fill([threadId, stale.text, "stale implicit"]).flat());
    expect({ statuses: [replay.status, named.status, implicit.status], notices: [named.body.noticeCode, implicit.body.noticeCode], recorded })
      .toEqual({ statuses: [202, 409, 409], notices: ["refused", "refused"], recorded: [] });
  } finally { db.close(); }
  expect((await api("PATCH", task, { archived: false })).status).toBe(200);
  const resumed = await send(stale);
  expect([resumed.status, resumed.body.message?.text]).toEqual([202, stale.text]);
}, 30000);

it("W-P09-COUNT roster and task pages count unarchived threads outside the window", async () => {
  const create = async (clientId: string) => (await api("POST", "/api/projects", { clientId, purpose: clientId, mode: "chat", members: [memberId], leadBotId: memberId })).body.group;
  const source = await create("count-source"), target = await create("count-target");
  const path = `/api/groups/${source.id}/tasks`;
  const add = async (title: string) => (await api("POST", path, { title })).body.task.threadId;
  const older = await add("Older");
  await api("PATCH", `${path}/${older}`, { archived: true });
  for (let i = 0; i < 10; i++) await add(`Piece ${i}`);
  const recent = await add("Recent");
  await api("PATCH", `${path}/${recent}`, { done: true });
  const roster = async (query = "") => (await api("GET", "/api/bots" + query)).body.groups.find((g: any) => g.id === source.id);
  const totals = (group: any) => [group.tasksTotal, group.tasksActiveTotal];
  const initial = await roster();
  const first = (await api("GET", path + "?limit=1")).body;
  const page = (await api("GET", path + "?before=" + encodeURIComponent(initial.tasksOlder))).body;
  await api("PATCH", `${path}/${recent}`, { archived: true });
  const sidebar = await roster("?view=sidebar");
  await api("PATCH", `${path}/${older}`, { archived: false });
  const reopened = await roster();
  const moved = (await api("POST", `${path}/${older}/move`, { toGroupId: target.id })).body;
  expect({
    windows: [initial, sidebar, reopened, await roster(), moved.group].map(totals),
    unseen: !initial.tasks.some((task: any) => task.threadId === older),
    pages: [first, page].map(p => [p.total, p.activeTotal]),
    searchable: page.tasks.some((task: any) => task.threadId === older && task.archivedAt != null),
  }).toEqual({
    windows: [[13, 12], [13, 11], [13, 12], [12, 11], [2, 2]],
    unseen: true, pages: [[13, 12], [13, 12]], searchable: true,
  });
});
