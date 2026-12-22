// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (DESIGN-BUSYQUEUE-1025 rev2 section 4, Rule C / R1 + R2), on a booted server: an owner message into an IDLE room
// meets a real write lock that lands right after the commit holding the room request insert (testing/lock-after-commit.ts takes
// BEGIN IMMEDIATE on a second connection at that moment). The request and the owner's line are one commit, so a lock can never leave
// a request with no words, and the owner is never answered 503: the words land once and a turn runs them.
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LOCK_AFTER_COMMIT_SOURCE, turnLog: { replies: ["Fixture reply one.", "Fixture reply two.", "Fixture reply three.", "Fixture reply four."] } });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => {
  if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|refus|queued|room|rror/.test(line)).slice(-150).join("\n") + "\n");
  await fixture?.close();
});
afterEach(async () => {
  const ids = lockAfterCommitLog(fixture.info.dataDir).filter(line => line.startsWith("taken ")).map(line => line.slice(6));
  await expect.poll(() => ids.every(id => lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`)), { timeout: 10_000, interval: 100 }).toBe(true);
});

const turnPrompts = () => existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).prompt ?? "")) : [];
function roomRows(groupId: string, threadId: string, text: string, sendId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const lines = db.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(threadId).map(row => String(row.text)).filter(line => line === text).length;
    const requests = db.prepare("SELECT state, source_message_id FROM room_requests WHERE group_id=? AND verb='owner_send' AND send_id=?").all(groupId, sendId)
      .map(row => `${String(row.state)}:${row.source_message_id ? "line" : "no-line"}`);
    return { lines, requests };
  } finally { db.close(); }
}
/** An idle room with one member on the fixture engine. */
async function idleRoom(name: string) {
  const bot = (await api("POST", "/api/bots", { name: `${name} lead` })).body.bot as { id: string };
  const made = await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status).toBe(201);
  return made.body.group as { id: string; threadId: string };
}
const LOCK_PATTERN = "INSERT INTO room_requests"; // the lock lands right after the commit that holds the request insert
async function sendUnderLock(id: string, holdMs = 3_000, extra: Record<string, unknown> = {}) {
  const room = await idleRoom(`Lock room ${id}`);
  const text = `fixture room words for ${id}`, sendId = `roomlock-send-${id}`;
  armLockAfterCommit(fixture.info.dataDir, LOCK_PATTERN, holdMs, id);
  await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
  const sent = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId, ...extra });
  // the seam really fired (a GREEN can never come from a missed lock)
  expect(lockAfterCommitLog(fixture.info.dataDir), `answered ${sent.status} ${JSON.stringify(sent.body)}`).toContain(`taken ${id}`);
  return { room, text, sendId, sent, released: lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`) };
}

// A 3 s lock also outlasts the member turn's first setup write after the commit (the speech begin, reply-state.ts): that turn then fails,
// which is the design's Parked P-6 (a lock met after the room turn is admitted), out of Rule C's scope. So W-R1a asserts what Rule C
// promises (accepted, the request done WITH its line, the words once) and W-R1a-visible that the owner is never left with silence.
it("W-R1a an idle room's owner message whose request commit is followed by a 3 s lock is accepted (202), and its request is done with its one line", async () => {
  const { room, text, sendId, sent } = await sendUnderLock("W-R1a");
  expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode }).toEqual({ status: 202, code: undefined, noticeCode: undefined });
  await expect.poll(() => roomRows(room.id, room.threadId, text, sendId), { timeout: 10_000, interval: 200 }).toEqual({ lines: 1, requests: ["done:line"] });
}, 60_000);

function roomAnswer(threadId: string, text: string): "ran" | "notice" | "silent" {
  if (turnPrompts().some(prompt => prompt.includes(text))) return "ran";
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM messages WHERE thread_id=? AND role!='user'").all(threadId);
    return rows.some(row => JSON.stringify(row).includes("could not answer")) ? "notice" : "silent";
  } finally { db.close(); }
}
it("W-R1a-visible after that lock the owner's landed words are answered or carry a visible could-not-answer notice, never silence", async () => {
  const { room, text, sent } = await sendUnderLock("W-R1a-visible");
  expect(sent.status).toBe(202);
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes("released W-R1a-visible"), { timeout: 10_000, interval: 100 }).toBe(true);
  await expect.poll(() => roomAnswer(room.threadId, text), { timeout: 15_000, interval: 200 }).toMatch(/^(ran|notice)$/);
}, 60_000);

it("W-R1c while the lock is held no owner_send request exists without its line (DROP: the root never commits apart from its words)", async () => {
  const { room, text, sendId, released } = await sendUnderLock("W-R1c");
  expect(released).toBe(false); // read inside the lock window
  expect(roomRows(room.id, room.threadId, text, sendId).requests.filter(state => state.endsWith(":no-line"))).toEqual([]);
}, 60_000);

it("W-R1b the same send id sent again after the lock is released is that one message: answered with its landed line, the words once", async () => {
  const { room, text, sendId } = await sendUnderLock("W-R1b");
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes("released W-R1b"), { timeout: 10_000, interval: 100 }).toBe(true);
  const again = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  // base: the try before left a request with no words, so this answer was "queued" (or a conflict) and the words never landed
  expect({ status: again.status, queued: again.body?.queued, landed: again.body?.message?.text }).toEqual({ status: 202, queued: undefined, landed: text });
  await new Promise(resolve => setTimeout(resolve, 1_500)); // nothing lands a second time later
  expect(roomRows(room.id, room.threadId, text, sendId)).toEqual({ lines: 1, requests: ["done:line"] });
}, 60_000);

// FABLE 38b2d87a43 HIGH-3: in goal mode the coordinator's goal card is the first write after the root commit. A 4.5 s lock outlasts its 1 s wait,
// so the goal cannot start; the owner's landed words must then carry a visible could-not-start notice (or the goal card, if it did land), never silence.
function goalAnswer(threadId: string): "card" | "notice" | "silent" {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM messages WHERE thread_id=? AND role!='user'").all(threadId).map(row => JSON.stringify(row));
    if (rows.some(row => row.includes("goal could not start"))) return "notice";
    return rows.some(row => row.includes("Goal in progress")) ? "card" : "silent";
  } finally { db.close(); }
}
it("W-GOAL a goal-mode owner message whose goal card meets the lock after the root commit is accepted, and the owner sees the goal card or a could-not-start notice", async () => {
  const { room, text, sendId, sent } = await sendUnderLock("W-GOAL", 4_500, { mode: "goal" });
  expect({ status: sent.status, code: sent.body?.code }).toEqual({ status: 202, code: undefined });
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes("released W-GOAL"), { timeout: 10_000, interval: 100 }).toBe(true);
  await expect.poll(() => goalAnswer(room.threadId), { timeout: 15_000, interval: 200 }).toMatch(/^(card|notice)$/);
  expect(roomRows(room.id, room.threadId, text, sendId)).toEqual({ lines: 1, requests: ["done:line"] });
}, 60_000);

// FABLE 38b2d87a43 HIGH-3 / FABLE f80c263b3d HIGH-1, the routine half: a room-goal routine run starts its goal through the same startGroupTurn
// (routines.ts startGoal, index.ts startGoal option). When its goal card meets the lock after the root commit the goal did not start, and the run
// must settle failed through the routine's own catch (failDispatch), never stay "running" with no goal behind it (the owner path's notice is not
// for a routine: the caught error goes back to its caller). Real path: POST /api/routines/:id/run on a booted server.
it("W-GOAL-ROUTINE a room-goal routine run whose goal card meets the lock after the root commit settles failed, never running with no goal", async () => {
  const lead = (await api("POST", "/api/bots", { name: "Routine goal lead" })).body.bot as { id: string };
  const made = await api("POST", "/api/groups", { name: "Routine goal room", memberIds: [lead.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
  expect(made.status).toBe(201);
  const room = made.body.group as { id: string };
  const created = await api("POST", "/api/routines", { name: "Routine goal under lock", prompt: "fixture routine goal words", target: "room-goal", groupId: room.id,
    botId: lead.id, runOn: "ember", schedule: { type: "once", at: Date.now() + 3_600_000 }, durationMinutes: 30 });
  expect(created.status).toBe(201);
  const routineId = created.body.routine.id as string;
  armLockAfterCommit(fixture.info.dataDir, LOCK_PATTERN, 4_500, "W-GOAL-ROUTINE");
  await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
  expect((await api("POST", `/api/routines/${routineId}/run`)).status).toBe(201);
  // the seam fired at the goal's root commit (a GREEN can never come from a missed lock)
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 15_000, interval: 100 }).toContain("taken W-GOAL-ROUTINE");
  const run = async () => ((await api("GET", "/api/routines")).body.runs as Array<{ routineId: string; status: string; threadId?: string; error?: string }>).find(r => r.routineId === routineId);
  await expect.poll(async () => (await run())?.status, { timeout: 20_000, interval: 250 }).toBe("failed");
  const settled = (await run())!;
  // the lock really met the goal card: the routine's words landed as the root, no goal card was written
  expect({ root: settled.threadId ? goalRootLanded(settled.threadId, "fixture routine goal words") : false, card: settled.threadId ? goalAnswer(settled.threadId) : "none" }).toEqual({ root: true, card: "silent" });
}, 60_000);
function goalRootLanded(threadId: string, text: string): boolean {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT text FROM messages WHERE thread_id=?").all(threadId).some(row => String(row.text).includes(text)); } finally { db.close(); }
}
