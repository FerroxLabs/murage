// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P04 step 0 item 5 (design r4 :304, 7.5 row :404): a project caught mid-close. Its close turn hangs (the hold engine), so it stays closing.
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CLOSE_1025_INSTRUMENTATION } from "./testing/project-close-1025.ts";
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>, memberId: string, leadId: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  // an engine whose turns hang: the close summary turn of the lead never ends, so the project stays mid-close
  // 1.0.25 could leave its close on the open side thread, while a new close targets Main.
  const close = CLOSE_1025_INSTRUMENTATION.replace("targetThreadId:deps.threadId", "targetThreadId:globalThis.closeThread1025(deps.groupId) ?? deps.threadId");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${close}
    const fs=await import('node:fs');const path=await import('node:path');
    globalThis.closeThread1025=id=>{
      const target=path.join(process.env.MURAGE_DATA_DIR,'close-thread-'+id);
      return fs.existsSync(target)?fs.readFileSync(target,'utf8'):undefined;
    };
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201); memberId = made.body.bot.id;
  await api("PATCH", `/api/bots/${memberId}`, { computer: "off", browser: false, composio: false });
  const holdModel = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hold").models.options[0].id;
  const lead = await api("POST", "/api/bots", { name: "Lead", modelSelection: { instanceId: "hold", model: holdModel } }); expect(lead.status).toBe(201); leadId = lead.body.bot.id;
  await api("PATCH", `/api/bots/${leadId}`, { computer: "off", browser: false, composio: false });
}, 30000);
afterAll(async () => { await fixture?.close(); });

const rows = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); } };
async function midClose(clientId: string) {
  const made = await api("POST", "/api/projects", { clientId, purpose: "Mid close", mode: "chat", members: [memberId, leadId], leadBotId: leadId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const mainId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Main piece" })).body.task.threadId as string;
  const sideId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Side piece" })).body.task.threadId as string;
  expect((await api("POST", `/api/groups/${groupId}/project/close`, {})).status).toBe(200);
  expect((await api("GET", `/api/groups/${groupId}/project`)).body).toMatchObject({ closing: true, closeStep: 1 });
  return { groupId, mainId, sideId };
}

it("W-P04-MIDCLOSE: a project still closing after step 0: an owner send starts a turn and holds the close; Archive sets closed and runs no close turn; Keep open drops the close", async () => {
  const one = await midClose("midclose-archive-1026");
  // A send the route refuses (its picked member is not in the room) runs nothing, so it leaves the close as it was.
  const refused = await api("POST", `/api/groups/${one.groupId}/messages`, { text: "not run", threadId: one.sideId, sendId: "midclose-refused-1", responderId: "not-a-member" });
  const afterRefused = { held: (await api("GET", `/api/groups/${one.groupId}/project`)).body.closeHeld ?? false, close: rows("SELECT state FROM room_requests WHERE group_id=? AND admission_key LIKE 'close%'", one.groupId).map((r) => r.state) };
  const closeThread = rows("SELECT target_thread_id AS thread FROM room_requests WHERE group_id=? AND admission_key LIKE 'close:%'", one.groupId)[0].thread;
  const closeLane = async () => (await api("GET", "/api/bots")).body.groups.find((g: any) => g.id === one.groupId).workingThreads[closeThread];
  expect(closeThread).not.toBe(one.sideId);
  for (let i = 0; i < 60 && !(await closeLane())?.botId; i++) await new Promise((r) => setTimeout(r, 100));
  expect((await closeLane())?.botId).toBe(leadId);
  const sent = await api("POST", `/api/groups/${one.groupId}/messages`, { text: "keep going on the side piece", threadId: one.sideId });
  // The owner's message runs (P5, design :304 :404): it starts a turn instead of waiting behind the hanging close turn, which is
  // stopped; the close is held, so the project still reads closing ("Archiving did not finish") and no close turn runs again.
  const ownerSend = () => rows("SELECT state FROM room_requests WHERE group_id=? AND verb='owner_send'", one.groupId).map((r) => r.state);
  for (let i = 0; i < 60 && !["running", "done"].includes(ownerSend()[0]); i++) await new Promise((r) => setTimeout(r, 250));
  const kept1 = ownerSend();
  const midSend = (await api("GET", `/api/groups/${one.groupId}/project`)).body;
  const closeAfterSend = rows("SELECT state FROM room_requests WHERE group_id=? AND admission_key LIKE 'close%'", one.groupId).map((r) => r.state);
  for (let i = 0; i < 60 && await closeLane(); i++) await new Promise((r) => setTimeout(r, 100));
  expect(await closeLane()).toBeUndefined();
  const archived = await api("POST", `/api/groups/${one.groupId}/project/close`, {});
  const afterArchive = (await api("GET", `/api/groups/${one.groupId}/project`)).body;
  const closeTurns = rows("SELECT admission_key AS key, state FROM room_requests WHERE group_id=? AND (admission_key LIKE 'close:%' OR admission_key LIKE 'close-lesson:%') ORDER BY admission_key", one.groupId);
  const two = await midClose("midclose-keep-1026");
  const kept = await api("POST", `/api/groups/${two.groupId}/project/reopen`, {});
  const afterKeep = (await api("GET", `/api/groups/${two.groupId}/project`)).body;
  const keptTurns = rows("SELECT state FROM room_requests WHERE group_id=? AND (admission_key LIKE 'close:%' OR admission_key LIKE 'close-lesson:%')", two.groupId);
  const resumed = await api("POST", `/api/groups/${two.groupId}/project/control/resume`, {});
  expect({ refused: refused.status, afterRefused, sent: sent.status, sendStarted: ["running", "done"].includes(kept1[0]) ? "started" : kept1, midClosing: midSend.closing, midHeld: midSend.closeHeld, closeAfterSend,
    archived: archived.status, archiveLifecycle: afterArchive.lifecycle, archiveClosing: afterArchive.closing, closeTurns: closeTurns.map((r) => r.state),
    kept: kept.status, keepLifecycle: afterKeep.lifecycle, keepClosing: afterKeep.closing, keptTurns: keptTurns.map((r) => r.state), resumed: resumed.status })
    .toEqual({ refused: 409, afterRefused: { held: false, close: ["running"] }, sent: 202, sendStarted: "started", midClosing: true, midHeld: true, closeAfterSend: ["cancelled"],
      archived: 200, archiveLifecycle: "closed", archiveClosing: false, closeTurns: ["cancelled"],
      kept: 200, keepLifecycle: "open", keepClosing: false, keptTurns: ["cancelled"], resumed: 200 });
}, 60000);

it("W-P04-MIDCLOSE-LATE: a send the room refuses after its own checks (an archived member pinned as responder) never answers a refusal with the close already held", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const spare = await api("POST", "/api/bots", { name: "Spare", modelSelection: { instanceId: "verification", model } }); expect(spare.status).toBe(201);
  const spareId = spare.body.bot.id as string;
  const made = await api("POST", "/api/projects", { clientId: "midclose-late-1026", purpose: "Mid close late", mode: "chat", members: [memberId, leadId, spareId], leadBotId: leadId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const sideId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Side piece" })).body.task.threadId as string;
  expect((await api("POST", `/api/groups/${groupId}/project/close`, {})).status).toBe(200);
  // archived, it stays a member of the room, so the route's responder check passes and only the turn start refuses it
  expect((await api("PATCH", `/api/bots/${spareId}`, { hidden: true })).status).toBe(200);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "for the archived member", threadId: sideId, sendId: "midclose-late-refused-1", responderId: spareId });
  const after = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const closeState = () => rows("SELECT state FROM room_requests WHERE group_id=? AND admission_key LIKE 'close:%'", groupId).map((r) => r.state);
  // the close not touched: its one request still waiting or running (the room may not have started it yet)
  const close = closeState().every((state) => state === "queued" || state === "running") ? "untouched" : closeState();
  // the send is refused by the turn start (409) and the close runs on untouched: never a refusal with the close stopped
  const refusedSend = { status: sent.status, closeHeld: after.closeHeld ?? false, close };
  // the owner's next, ordinary send is accepted, and only then is the close held and its request cancelled
  const next = await api("POST", `/api/groups/${groupId}/messages`, { text: "an ordinary message", threadId: sideId, sendId: "midclose-late-accepted-1" });
  const acceptedSend = { status: next.status, closeHeld: (await api("GET", `/api/groups/${groupId}/project`)).body.closeHeld ?? false, close: closeState() };
  expect({ refusedSend, acceptedSend }).toEqual({ refusedSend: { status: 409, closeHeld: false, close: "untouched" },
    acceptedSend: { status: 202, closeHeld: true, close: ["cancelled"] } });
}, 60000);

it("W-P04-MIDCLOSE-FALLBACK: with the room queue off, an owner send to a project still closing is accepted into the fallback queue, holds the close, stops its turn and then runs", async () => {
  // its own lead: the shared Lead may still hold a hung turn from the rows above, and a busy lead would leave this close turn queued
  const holdModel = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hold").models.options[0].id;
  const lead = await api("POST", "/api/bots", { name: "Fallback lead", modelSelection: { instanceId: "hold", model: holdModel } }); expect(lead.status).toBe(201);
  await api("PATCH", `/api/bots/${lead.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: "midclose-fallback-1026", purpose: "Mid close fallback", mode: "chat", members: [memberId, lead.body.bot.id], leadBotId: lead.body.bot.id }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const sideId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Side piece" })).body.task.threadId as string;
  writeFileSync(join(fixture.info.dataDir, `close-thread-${groupId}`), sideId);
  expect((await api("POST", `/api/groups/${groupId}/project/close`, {})).status).toBe(200);
  const closeState = () => rows("SELECT state FROM room_requests WHERE group_id=? AND admission_key LIKE 'close:%'", groupId).map((r) => r.state);
  // the lead's close turn is running (it hangs), so the room is working and the send takes the queue branch
  for (let i = 0; i < 60 && closeState()[0] !== "running"; i++) await new Promise((r) => setTimeout(r, 250));
  expect(closeState()).toEqual(["running"]);
  expect(rows("SELECT target_thread_id AS thread FROM room_requests WHERE group_id=? AND admission_key LIKE 'close:%'", groupId)[0].thread).toBe(sideId);
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  try {
    const words = "fallback words for the side piece";
    const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: words, threadId: sideId, sendId: "midclose-fallback-1", responderId: memberId });
    const held = (await api("GET", `/api/groups/${groupId}/project`)).body;
    const chip = () => rows("SELECT status, message_id AS messageId FROM owner_sends WHERE send_id=?", "midclose-fallback-1").map((r) => r.status as string);
    // the close turn stopped, the room is free: the waiting message starts (P5: an owner message runs, never waits behind a close turn)
    for (let i = 0; i < 60 && chip()[0] === "queued"; i++) await new Promise((r) => setTimeout(r, 250));
    // which queue took it: the fallback answers with the owner_sends chip's queue id; the room queue with a room request id
    const queueId = String(sent.body.queueId);
    // it ran: the chip started (a refused or cancelled chip is not a run) and its transcript line, by the chip's message id, is on the side thread
    const ran = rows("SELECT status, message_id AS messageId FROM owner_sends WHERE queue_id=?", queueId)[0] as { status: string; messageId: string | null } | undefined;
    const landed = ran?.messageId ? rows("SELECT text FROM messages WHERE thread_id=? AND id=?", sideId, ran.messageId)[0]?.text : undefined;
    const run = ran && ["started", "delivered"].includes(ran.status) && landed === words ? "started, line on the side thread" : { status: ran?.status ?? "none", landed: landed ?? null };
    const queuedAs = rows("SELECT id FROM room_requests WHERE id=?", queueId).length ? "room request" : rows("SELECT queue_id FROM owner_sends WHERE queue_id=?", queueId).length ? "fallback chip" : "none";
    expect({ status: sent.status, queued: sent.body.queued, queuedAs, closeHeld: held.closeHeld ?? false, closing: held.closing, close: closeState(), run })
      .toEqual({ status: 202, queued: true, queuedAs: "fallback chip", closeHeld: true, closing: true, close: ["cancelled"], run: "started, line on the side thread" });
  } finally { await api("PATCH", "/api/config", { features: { roomsQueue: true } }); }
}, 60000);

it("W-P04-MIDCLOSE-OWNER: a waiting close on the idle thread cannot interrupt the owner's new turn", async () => {
  const made = await api("POST", "/api/projects", { clientId: "midclose-owner-1026", purpose: "Waiting close", mode: "chat", members: [memberId, leadId], leadBotId: leadId });
  expect(made.status).toBe(200);
  const { id, threadId } = made.body.group;
  // Leave the historical receipt waiting for the owner before the dispatcher can claim it.
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
  try {
    db.exec(`CREATE TRIGGER waiting_close AFTER INSERT ON room_requests WHEN NEW.admission_key LIKE 'close:%'
      BEGIN UPDATE room_requests SET state='waiting_owner',waiting_since=NEW.created_at WHERE id=NEW.id; END`);
    expect((await api("POST", `/api/groups/${id}/project/close`, {})).status).toBe(200);
  } finally { db.exec("DROP TRIGGER IF EXISTS waiting_close"); db.close(); }
  const close = () => rows("SELECT state FROM room_requests WHERE group_id=? AND target_thread_id=? AND admission_key LIKE 'close:%'", id, threadId)[0]?.state;
  expect(close()).toBe("waiting_owner");
  const sent = await api("POST", `/api/groups/${id}/messages`, { text: "Continue here", threadId, responderId: memberId, sendId: "midclose-owner-1" });
  expect([sent.status, sent.body.queued ?? false]).toEqual([202, false]);
  const replied = async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages.some((m: any) => m.role === "bot" && m.kind === "text" && m.turnId);
  for (let i = 0; i < 100 && !(await replied()); i++) await new Promise((r) => setTimeout(r, 100));
  expect({ close: close(), replied: await replied() }).toEqual({ close: "cancelled", replied: true });
}, 60000);
