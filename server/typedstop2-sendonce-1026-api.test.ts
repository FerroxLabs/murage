// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 q1026-typedstop2, ported onto fix/1026-final (MAIN-RULING :34187(d), :34194(3)): ASTRA :34004 and its follow-ups, a room chip's Send
// again runs once per chip, on a booted server through the real room send route only (POST /api/groups/:id/messages, resend). Rows (d)-(k)
// as on fix/1026-typedstop2 38c3670ed4 (server/typedstop2-forget-queue-1026-api.test.ts); the Forget rows (a)-(c) of that file stay on that
// lineage (they test its forget_held column, which this tree does not have). (j), the same chip through POST /api/groups/:id/send-actions,
// is in pm-sends-102-r3-api.test.ts.
// Owners: witness + send route = q1026-typedstop2; rulings = MAIN. Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { forgetInOwnerSends, neutralizeRestoredSends } from "./send-store.ts";
import { forgetInRoomRequests } from "./room-requests.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function authorize() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
const rowsOf = (sql: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all() as Array<Record<string, unknown>>; } finally { db.close(); }
};
const ownerSends = () => rowsOf("SELECT send_id, status, text, prompt FROM owner_sends ORDER BY seq") as Array<{ send_id: string; status: string; text: string; prompt: string | null }>;
const statusOf = (sendId: string) => ownerSends().find(row => row.send_id === sendId)?.status;
const prompts = () => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(Boolean) : [];
const gate = () => join(fixture.info.dataDir, "reply-gate");

beforeAll(async () => {
  // an engine whose reply waits for a gate file, so the room can be held working and freed on cue (as typedstop2-forget-sendagain-1026-api)
  // the memory core switch on: the owner's Settings Forget by phrase is answered by the door and rewrites the chats
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    process.env.MURAGE_MEMCORE='1';
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.gate={driver:'claudeAgent',displayName:'Gate fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_REPLY_GATE:path.join(process.env.MURAGE_DATA_DIR,'reply-gate'),FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  await authorize();
}, 30000);
afterAll(async () => { await fixture?.close(); });

/** A project with a gated lead and a pinned member, one task chat, and a way to hold the room working on the lead's turn. */
async function room(tag: string) {
  const instances = (await api("GET", "/api/instances")).body.instances;
  const modelOf = (id: string) => instances.find((i: any) => i.instanceId === id).models.options[0].id;
  const lead = await api("POST", "/api/bots", { name: `Gatelead ${tag}`, modelSelection: { instanceId: "gate", model: modelOf("gate") } }); expect(lead.status).toBe(201);
  const pinned = await api("POST", "/api/bots", { name: `Pinned ${tag}`, modelSelection: { instanceId: "verification", model: modelOf("verification") } }); expect(pinned.status).toBe(201);
  const leadId = lead.body.bot.id as string, pinnedId = pinned.body.bot.id as string;
  for (const id of [leadId, pinnedId]) await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false });
  const made = await api("POST", "/api/projects", { clientId: `typedstop2q-${tag}`, purpose: "Held words", mode: "chat", members: [leadId, pinnedId], leadBotId: leadId }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const threadId = (await api("POST", `/api/groups/${groupId}/tasks`, { title: `Held piece ${tag}` })).body.task.threadId as string;
  const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
  // Project threads run independently, so the redirect must hold the thread these sends target.
  const hold = async (again = "") => {
    rmSync(gate(), { force: true });
    const words = `redirect holds the room ${tag}${again}`;
    expect((await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: `redirect-typedstop2q-${tag}${again}`, text: words, threadId })).status).toBe(200);
    await expect.poll(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").includes(words), { timeout: 20000 }).toBe(true);
  };
  const send = (body: Record<string, unknown>) => api("POST", `/api/groups/${groupId}/messages`, { threadId, responderId: pinnedId, ...body });
  const chip = async (sendId: string) => ((await api("GET", "/api/bots")).body.pendingSends?.[threadId] ?? []).find((item: any) => item.sendId === sendId);
  // the task chat itself working: the lead's turn there waits for the gate, so a room send to the chat waits in the room queue
  const holdTask = async () => {
    rmSync(gate(), { force: true });
    const words = `the lead holds the task ${tag}`;
    expect((await send({ text: words, sendId: `typedstop2q-lead-${tag}`, responderId: leadId })).status).toBeLessThan(300);
    await expect.poll(() => existsSync(dumpFile) && readFileSync(dumpFile, "utf8").includes(words), { timeout: 20000 }).toBe(true);
  };
  return { groupId, threadId, pinnedId, hold, holdTask, send, chip };
}

// r10 ASTRA :34004 (MAIN assigns): a room chip's Send again runs once per chip. The composer mints a new actionId per press (Composer.tsx
// legacy resend), so a second press, a retry of the first press and a press after a restart all reach POST /api/groups/:id/messages with the
// chip's send id; only the first runs (its replacement id r-<actionId>, as an owner send's), the rest answer with that one run.
it("(d) rooms queue on: two Send again presses on a room chip, a retry and a press after a restart start exactly one round", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: true } })).status).toBe(200);
  const r = await room("d");
  await r.hold();
  const words = "ask about the ladder d", sendId = "typedstop2q-twice-0001";
  // the owner's words, pinned to a member who is then hidden, wait in the room queue and close as a refused chip
  expect((await r.send({ text: words, sendId })).body?.queued).toBe(true);
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate(), "");
  await expect.poll(() => statusOf(sendId), { timeout: 20000 }).toBe("refused");
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: false })).status).toBe(200);
  const before = prompts().length;
  const lines = () => Number(rowsOf("SELECT count(*) AS n FROM messages WHERE role='user' AND text='ask about the ladder d'")[0]?.n ?? 0);
  const runs = () => prompts().slice(before).filter(line => line.includes("about the ladder d")).length;
  const press = (actionId: string) => r.send({ text: words, sendId, resend: true, actionId });
  const first = await press("typedstop2q-twice-a");
  await expect.poll(runs, { timeout: 30000, message: "setup: the first Send again ran" }).toBe(1);
  const second = await press("typedstop2q-twice-b"), retry = await press("typedstop2q-twice-a");
  const chipAfter = Boolean(await r.chip(sendId));
  await fixture.restart(); await authorize();
  const afterRestart = await press("typedstop2q-twice-c");
  await new Promise(resolve => setTimeout(resolve, 8000));
  expect({
    statuses: [first.status, second.status, retry.status, afterRestart.status], chipAfter, chipAfterRestart: Boolean(await r.chip(sendId)),
    lines: lines(), runs: runs(),
  }, JSON.stringify({ sends: ownerSends().map(row => [row.send_id, row.status]), requests: rowsOf("SELECT send_id, state FROM room_requests WHERE verb='owner_send'") })).toEqual({
    statuses: [202, 202, 202, 202], chipAfter: false, chipAfterRestart: false, lines: 1, runs: 1,
  });
}, 120000);

// r10 ASTRA :34004, the same with the rooms queue off: the chip closed by the owner_sends queue, two presses start one round.
it("(e) rooms queue off: two Send again presses on a room chip start exactly one round", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  const r = await room("e");
  await r.hold();
  const words = "ask about the kettle e", sendId = "typedstop2q-twice-0002";
  expect((await r.send({ text: words, sendId })).body?.queued).toBe(true);
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate(), "");
  await expect.poll(() => statusOf(sendId), { timeout: 20000 }).toBe("refused");
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: false })).status).toBe(200);
  const chip = await r.chip(sendId);
  await r.hold();
  const before = prompts().length;
  const runs = () => prompts().slice(before).filter(line => line.includes("about the kettle e")).length;
  const press = (actionId: string) => r.send({ text: words, sendId, resend: true, actionId, ...(chip?.stopGen ? { stopGen: chip.stopGen } : {}) });
  const first = await press("typedstop2q-twice-d"), second = await press("typedstop2q-twice-e");
  writeFileSync(gate(), "");
  await expect.poll(runs, { timeout: 30000, message: `setup: the first Send again ran ${JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))}` }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 8000));
  const lines = Number(rowsOf("SELECT count(*) AS n FROM messages WHERE role='user' AND text='ask about the kettle e'")[0]?.n ?? 0);
  expect({ statuses: [first.status, second.status], chipAfter: Boolean(await r.chip(sendId)), lines, runs: runs() },
    JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({ statuses: [202, 202], chipAfter: false, lines: 1, runs: 1 });
}, 120000);

/** A refused room chip (its pinned member hidden while it waited), the member back, and the room held working again. */
async function busyChip(tag: string, words: string, sendId: string, roomsQueue = true) {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue } })).status).toBe(200);
  const r = await room(tag);
  await r.hold();
  expect((await r.send({ text: words, sendId })).body?.queued).toBe(true);
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate(), "");
  await expect.poll(() => statusOf(sendId), { timeout: 20000 }).toBe("refused");
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: false })).status).toBe(200);
  const chip = await r.chip(sendId);
  await r.hold("-again");
  const press = (actionId: string) => r.send({ text: words, sendId, resend: true, actionId, ...(chip?.stopGen ? { stopGen: chip.stopGen } : {}) });
  const lines = () => Number(rowsOf(`SELECT count(*) AS n FROM messages WHERE role='user' AND text='${words}'`)[0]?.n ?? 0);
  return { r, press, lines, before: prompts().length };
}

// r10 OPUS (de6c7ba53a): the busy room's queue path. Two presses while the room works queue one request and start one round.
it("(f) rooms queue on: two Send again presses on a room chip while the room works start exactly one round", async () => {
  const words = "ask about the lantern f", sendId = "typedstop2q-twice-0003";
  const { press, lines, before } = await busyChip("f", words, sendId);
  const runs = () => prompts().slice(before).filter(line => line.includes("about the lantern f")).length;
  const first = await press("typedstop2q-twice-f1"), second = await press("typedstop2q-twice-f2");
  writeFileSync(gate(), "");
  await expect.poll(runs, { timeout: 30000, message: "setup: the first Send again ran" }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 8000));
  expect({ queued: [first.body?.queued, second.body?.queued], lines: lines(), runs: runs() },
    JSON.stringify(rowsOf("SELECT send_id, state FROM room_requests WHERE verb='owner_send'"))).toEqual({ queued: [true, true], lines: 1, runs: 1 });
}, 120000);

// r10 OPUS High (de6c7ba53a): a queued Send again whose request the room closes without a line gives the chip back, words and all.
it("(g) rooms queue on: a queued Send again the room closes without running brings the chip back, and it then runs once", async () => {
  const words = "ask about the compass g", sendId = "typedstop2q-twice-0004";
  const { r, press, lines, before } = await busyChip("g", words, sendId);
  const first = await press("typedstop2q-twice-g1");
  expect(first.body?.queued).toBe(true);
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate(), "");
  // setup: both of the send's room requests (the first, then the press's) have closed
  const closed = () => rowsOf(`SELECT state FROM room_requests WHERE verb='owner_send' AND send_id='${sendId}'`).filter(row => !["queued", "running"].includes(String(row.state))).length;
  await expect.poll(closed, { timeout: 20000, message: "setup: the press's request closed" }).toBe(2);
  const chipBack = (await r.chip(sendId))?.text ?? null;
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: false })).status).toBe(200);
  const again = await press("typedstop2q-twice-g2");
  // the line lands at once (the room is free now): read from messages.db, waiting at most 20 s, then 8 s for any second round
  for (const until = Date.now() + 20000; !lines() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250));
  await new Promise(resolve => setTimeout(resolve, 8000));
  const runs = prompts().slice(before).filter(line => line.includes("about the compass g")).length;
  expect({ chipBack, again: again.status, lines: lines(), runs }).toEqual({ chipBack: words, again: 202, lines: 1, runs: 1 });
}, 120000);

// r11 ASTRA High (de6c7ba53a, open at c670ce9e14): a busy room with the rooms queue OFF queues each press in the owner_sends queue as its own
// replacement send r-<actionId> (index.ts queueChannelMessage -> send-store.ts accept/resendAction), so two presses queued two runs. ((e) is
// not this path: its second hold() reuses the redirect's clientId, so the room is idle when it presses.) Two presses and a retry of the first,
// while the room works, wait as ONE send; a press after the line landed answers with that line.
async function pressTwiceBusyOff(tag: string, words: string, sendId: string, chipQueueOn: boolean) {
  const { r, press, lines, before } = await busyChip(tag, words, sendId, chipQueueOn);
  // the owner turns the rooms queue off while the chip is shown: the presses wait in the owner_sends queue
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  const first = await press(`typedstop2q-twice-${tag}1`), second = await press(`typedstop2q-twice-${tag}2`), retry = await press(`typedstop2q-twice-${tag}1`);
  const waiting = ownerSends().filter(row => row.status === "queued" && (row.send_id === sendId || row.send_id?.startsWith(`r-typedstop2q-twice-${tag}`))).length;
  return { r, press, lines, before, first, second, retry, waiting, chipAfter: Boolean(await r.chip(sendId)) };
}

it("(h) rooms queue off: two Send again presses and a retry on a room chip while the room works start exactly one round", async () => {
  const words = "ask about the beacon h", sendId = "typedstop2q-twice-0005";
  const { press, lines, before, first, second, retry, waiting, chipAfter } = await pressTwiceBusyOff("h", words, sendId, true);
  const runs = () => prompts().slice(before).filter(line => line.includes("about the beacon h")).length;
  writeFileSync(gate(), "");
  await expect.poll(runs, { timeout: 30000, message: "setup: the first Send again ran" }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 8000));
  const late = await press("typedstop2q-twice-h3");
  await new Promise(resolve => setTimeout(resolve, 4000));
  expect({
    queued: [first.body?.queued, second.body?.queued, retry.body?.queued], oneSend: new Set([first.body?.queueId, second.body?.queueId, retry.body?.queueId]).size,
    waiting, chipAfter, late: [late.status, late.body?.message?.text ?? null], lines: lines(), runs: runs(),
  }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({
    queued: [true, true, true], oneSend: 1, waiting: 1, chipAfter: false, late: [202, words], lines: 1, runs: 1,
  });
}, 120000);

// The same with the chip itself made in the owner_sends queue (rooms queue off throughout). Only the waiting sends are counted: that thread's
// owner_sends queue does not drain after its refused line (a pending release cleanup, send-store.ts drainable; inherited, reported, not this fix).
it("(i) rooms queue off throughout: two Send again presses and a retry on a room chip while the room works wait as one send", async () => {
  const { first, second, retry, waiting, chipAfter } = await pressTwiceBusyOff("i", "ask about the anchor i", "typedstop2q-twice-0006", false);
  writeFileSync(gate(), "");
  expect({ queued: [first.body?.queued, second.body?.queued, retry.body?.queued], oneSend: new Set([first.body?.queueId, second.body?.queueId, retry.body?.queueId]).size, waiting, chipAfter },
    JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({ queued: [true, true, true], oneSend: 1, waiting: 1, chipAfter: false });
}, 120000);

// r12 ASTRA High (26edfb297a): a restore-held room chip whose Send again waited in the owner_sends queue (rooms queue off, room busy) keeps its
// original beside the replacement (MAIN RULING 1115-PMSENDS-R2 item 2). Once that replacement landed and the room is idle, a later press with the
// same restore token answers with the landed line; it never starts the words a second time (the idle start path, index.ts startGroupTurn).
it("(k) rooms queue off: a restore-held chip released while the room worked is not run again by a later press on the idle room", async () => {
  const words = "ask about the harbour k", sendId = "typedstop2q-restore-0007";
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  const r = await room("k");
  await r.hold();
  expect((await r.send({ text: words, sendId })).body?.queued).toBe(true);
  // a backup restore holds the waiting send as a chip with a fresh token (send-store.ts neutralizeRestoredSends, as pm-sends-102-r3-api restore())
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=10000"); db.exec("BEGIN IMMEDIATE"); neutralizeRestoredSends(db); db.exec("COMMIT"); } finally { db.close(); }
  const token = rowsOf(`SELECT restore_gen FROM owner_sends WHERE send_id='${sendId}' AND restore_held=1`)[0]?.restore_gen as string | undefined;
  expect(token, "setup: the restore held the chip").toEqual(expect.any(String));
  const before = prompts().length;
  const runs = () => prompts().slice(before).filter(line => line.includes("about the harbour k")).length;
  const lines = () => Number(rowsOf(`SELECT count(*) AS n FROM messages WHERE role='user' AND text='${words}'`)[0]?.n ?? 0);
  const press = (actionId: string) => r.send({ text: words, sendId, resend: true, actionId, restoreGen: token });
  expect((await press("typedstop2q-restore-k1")).body?.queued, "setup: the room was working at the first press").toBe(true);
  writeFileSync(gate(), "");
  await expect.poll(lines, { timeout: 30000, message: "setup: the first press's send landed" }).toBe(1);
  await new Promise(resolve => setTimeout(resolve, 8000));
  const later = await press("typedstop2q-restore-k2");
  await new Promise(resolve => setTimeout(resolve, 6000));
  expect({ later: [later.status, later.body?.message?.text ?? null], lines: lines(), runs: runs() }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status])))
    .toEqual({ later: [202, words], lines: 1, runs: 1 });
}, 120000);

// MAIN-RULING :34337: the same once-per-chip rule on the receipt-scoped Send again route (POST /api/groups/:id/send-actions, send-delivery.ts
// sendActionRequest) for a chip no restore held. Each press mints its own action and replacement id; the second press runs nothing and is told
// so with a 409 the app takes as final (send-delivery.ts accepts only its own replacement), never a 202 naming the first press's replacement.
it("(l) a room chip no restore held: two Send again presses through send-actions run it once, the second answers 409", async () => {
  const words = "ask about the rudder l", sendId = "typedstop2q-actions-0008";
  const { r, lines, before } = await busyChip("l", words, sendId);
  const runs = () => prompts().slice(before).filter(line => line.includes("about the rudder l")).length;
  const held = rowsOf(`SELECT attempt_id, revision, binding_epoch, stop_gen FROM send_attempts WHERE send_id='${sendId}'`)[0]!;
  expect(held, "setup: the chip has its receipt").toBeTruthy();
  const press = (n: number) => api("POST", `/api/groups/${r.groupId}/send-actions`, { contract: 1, kind: "resend", actionId: `typedstop2q-actions-l${n}`, threadId: r.threadId,
    sendId, attemptId: held.attempt_id, receiptRevision: held.revision, bindingEpoch: held.binding_epoch, replacementSendId: `r-typedstop2q-actions-l${n}`,
    ...(held.stop_gen ? { stopGen: held.stop_gen } : {}), confirmDuplicate: false });
  const first = await press(1);
  expect(first.status, `setup: the first press was accepted ${JSON.stringify(first.body)}`).toBe(202);
  const second = await press(2);
  writeFileSync(gate(), "");
  await expect.poll(runs, { timeout: 30000, message: "setup: the first press ran" }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 8000));
  expect({ second: [second.status, second.body?.code ?? null], lines: lines(), runs: runs() }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status])))
    .toEqual({ second: [409, "stale_action"], lines: 1, runs: 1 });
}, 120000);

// r13 ASTRA High (1a18773a51): a restore while a taken chip's Send again waits in the room queue. The restore expires that request, and boot
// recovery gives the chip back (index.ts keepRefusedOwnerSend -> send-store.ts reopenTaken). The chip comes back held by THIS restore, as
// every other chip the restore found (send-store.ts neutralizeRestoredSends): a press from before the restore through send-actions runs
// nothing (409), and a press with the new token runs the words once.
it("(m) rooms queue on: a restore while a taken chip's Send again waits gives the chip back held by the restore's token", async () => {
  const words = "ask about the lighthouse m", sendId = "typedstop2q-restore-0009";
  const { r, press, lines, before } = await busyChip("m", words, sendId);
  const runs = () => prompts().slice(before).filter(line => line.includes("about the lighthouse m")).length;
  const held = rowsOf(`SELECT attempt_id, revision, binding_epoch, stop_gen FROM send_attempts WHERE send_id='${sendId}'`)[0]!;
  expect(held, "setup: the chip has its receipt").toBeTruthy();
  expect((await press("typedstop2q-restore-m1")).body?.queued, "setup: the room was working at the press").toBe(true);
  expect(statusOf(sendId), "setup: the press took the chip").toBe("cancelled");
  // what a restore does to the waiting work (as pm-sends-102-r3-api restore(): project-tables.ts expires the waiting room request with the
  // restored note, send-store.ts neutralizeRestoredSends holds the chips under a new token), then the restored start (boot recovery)
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=10000"); db.exec("BEGIN IMMEDIATE");
    db.prepare(`UPDATE room_requests SET state='expired', outcome_note='restored', finished_at=?, waiting_since=NULL WHERE state IN ('queued','running','waiting_owner','waiting_bot') AND verb='owner_send' AND send_id IS NOT NULL`).run(Date.now());
    neutralizeRestoredSends(db);
    db.exec("COMMIT");
  } finally { db.close(); }
  await fixture.restart(); await authorize();
  const token = rowsOf("SELECT token FROM send_restore_generation WHERE id=1")[0]?.token as string;
  const chipBack = rowsOf(`SELECT status, restore_held, restore_gen FROM owner_sends WHERE send_id='${sendId}'`)[0] ?? null;
  const waiting = () => rowsOf(`SELECT state FROM room_requests WHERE verb='owner_send' AND send_id='${sendId}' AND state IN ('queued','running')`).length
    + ownerSends().filter(row => ["queued", "sending"].includes(row.status) && row.send_id.startsWith("r-typedstop2q-restore-m")).length;
  const stale = await api("POST", `/api/groups/${r.groupId}/send-actions`, { contract: 1, kind: "resend", actionId: "typedstop2q-restore-m2", threadId: r.threadId,
    sendId, attemptId: held.attempt_id, receiptRevision: held.revision, bindingEpoch: held.binding_epoch, replacementSendId: "r-typedstop2q-restore-m2",
    ...(held.stop_gen ? { stopGen: held.stop_gen } : {}), confirmDuplicate: false });
  const waitingAfterStale = waiting();
  rmSync(gate(), { force: true });
  const again = await r.send({ text: words, sendId, resend: true, actionId: "typedstop2q-restore-m3", restoreGen: token });
  writeFileSync(gate(), "");
  for (const until = Date.now() + 20000; !lines() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250));
  await new Promise(resolve => setTimeout(resolve, 8000));
  expect({ chipBack, stale: [stale.status, stale.body?.code ?? null], waitingAfterStale, again: again.status, lines: lines(), runs: runs() },
    JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({
    chipBack: { status: "refused", restore_held: 1, restore_gen: token }, stale: [409, "stale_action"], waitingAfterStale: 0, again: 202, lines: 1, runs: 1,
  });
}, 150000);

// Opus r13 N2 (inherited): the two Send again routes mixed on one room chip no restore held. The app's receipt-scoped press
// (POST /api/groups/:id/send-actions) and the legacy room resend (POST /api/groups/:id/messages, resend) each mint their own action, so the
// second press, whichever route it takes, must run nothing: the words land once and start one round.
async function mixedPresses(tag: string, words: string, sendId: string, actionsFirst: boolean) {
  const { r, press, lines, before } = await busyChip(tag, words, sendId);
  const runs = () => prompts().slice(before).filter(line => line.includes(words.slice(4))).length;
  const held = rowsOf(`SELECT attempt_id, revision, binding_epoch, stop_gen FROM send_attempts WHERE send_id='${sendId}'`)[0]!;
  expect(held, "setup: the chip has its receipt").toBeTruthy();
  const action = (n: number) => api("POST", `/api/groups/${r.groupId}/send-actions`, { contract: 1, kind: "resend", actionId: `typedstop2q-mixed-${tag}${n}`, threadId: r.threadId,
    sendId, attemptId: held.attempt_id, receiptRevision: held.revision, bindingEpoch: held.binding_epoch, replacementSendId: `r-typedstop2q-mixed-${tag}${n}`,
    ...(held.stop_gen ? { stopGen: held.stop_gen } : {}), confirmDuplicate: false });
  const first = actionsFirst ? await action(1) : await press(`typedstop2q-mixed-${tag}1`);
  expect(first.status, `setup: the first press was accepted ${JSON.stringify(first.body)}`).toBe(202);
  const second = actionsFirst ? await press(`typedstop2q-mixed-${tag}2`) : await action(2);
  writeFileSync(gate(), "");
  await expect.poll(runs, { timeout: 30000, message: "setup: the first press ran" }).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 8000));
  return { second, lines: lines(), runs: runs() };
}

it("(n) a room chip no restore held: Send again through send-actions, then through the room resend, runs it once", async () => {
  const { lines, runs } = await mixedPresses("n", "ask about the anvil n", "typedstop2q-mixed-0010", true);
  expect({ lines, runs }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({ lines: 1, runs: 1 });
}, 120000);

// (the room resend took the chip, so the app's press is answered target_dismissed: final there, it drops the chip, src/state/store.tsx)
it("(o) a room chip no restore held: Send again through the room resend, then through send-actions, runs it once and the second is dismissed", async () => {
  const { second, lines, runs } = await mixedPresses("o", "ask about the bellows o", "typedstop2q-mixed-0011", false);
  expect({ second: [second.status, second.body?.code ?? null], lines, runs }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status])))
    .toEqual({ second: [409, "target_dismissed"], lines: 1, runs: 1 });
}, 120000);

// r14 Medium (index.ts keepRefusedOwnerSend): a Forget lands while a taken chip's Send again waits in the room queue. This Forget closes that
// request under its hold (room-requests.ts forgetInRoomRequests), and the chip the press took comes back (send-store.ts reopenTaken) under the
// Forget's hold: word-free, never sent. Its Send again through either route answers forget_held and nothing reaches the engine.
// This step covers the two Forget sweeps on the waiting work (send-store.ts forgetInOwnerSends, room-requests.ts forgetInRoomRequests), then the
// restart's recovery makes the chip (as H7-RESTART, forgetfence-api6-1026-api): the Settings phrase Forget first stops every turn
// (memory/settings.ts forgetPhraseStopped), which frees the room, so the press would run before its sweep.
it("(p) rooms queue on: a Forget while a taken chip's Send again waits gives the chip back held by the Forget, and Send again runs nothing", async () => {
  const secret = "Zentrovale", words = `ask about the ${secret} lamp p`, sendId = "typedstop2q-forget-0012";
  const { r, press, lines, before } = await busyChip("p", words, sendId);
  const ran = (needle: string) => prompts().slice(before).filter(line => line.includes(needle)).length;
  const held = rowsOf(`SELECT attempt_id, revision, binding_epoch, stop_gen FROM send_attempts WHERE send_id='${sendId}'`)[0]!;
  expect(held, "setup: the chip has its receipt").toBeTruthy();
  expect((await press("typedstop2q-forget-p1")).body?.queued, "setup: the room was working at the press").toBe(true);
  expect(statusOf(sendId), "setup: the press took the chip").toBe("cancelled");
  const scrub = (text: string) => text.split(secret).join("[forgotten]");
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=10000"); db.exec("BEGIN IMMEDIATE");
    forgetInOwnerSends(db, scrub, null);
    expect(forgetInRoomRequests(db, scrub, null).held.length, "setup: the Forget held the waiting request").toBeGreaterThan(0);
    db.exec("COMMIT");
  } finally { db.close(); }
  await fixture.restart(); await authorize();
  await expect.poll(async () => Boolean(await r.chip(sendId)), { timeout: 20000, message: "setup: the restart's recovery gave the chip back" }).toBe(true);
  const chip = await r.chip(sendId);
  const routePress = await r.send({ text: chip.text, sendId, resend: true, actionId: "typedstop2q-forget-p2", ...(chip.stopGen ? { stopGen: chip.stopGen } : {}) });
  const actionPress = await api("POST", `/api/groups/${r.groupId}/send-actions`, { contract: 1, kind: "resend", actionId: "typedstop2q-forget-p3", threadId: r.threadId,
    sendId, attemptId: held.attempt_id, receiptRevision: held.revision, bindingEpoch: held.binding_epoch, replacementSendId: "r-typedstop2q-forget-p3",
    ...(held.stop_gen ? { stopGen: held.stop_gen } : {}), confirmDuplicate: false });
  writeFileSync(gate(), "");
  await new Promise(resolve => setTimeout(resolve, 8000));
  expect({ chip: [chip.noticeDetail, String(chip.text).includes(secret)], routePress: [routePress.status, routePress.body?.code ?? null], actionPress: [actionPress.status, actionPress.body?.code ?? null],
    lines: lines(), secretRan: ran(secret), tailRan: ran("lamp p") }, JSON.stringify(ownerSends().map(row => [row.send_id, row.status]))).toEqual({
    chip: ["forgotten", false], routePress: [409, "forget_held"], actionPress: [409, "forget_held"], lines: 0, secretRan: 0, tailRan: 0,
  });
}, 150000);

// :34337 queue-OFF drain stall (diagnosed q1026-typedstop2 r14): with the rooms queue off, a waiting room send the owner_sends queue drains and
// the room refuses at once (its pinned member hidden) wrote no line and asked no engine, but its pending release cleanup held that chat's
// owner_sends queue (send-store.ts drainable): the owner's next waiting line never ran. The next line runs once the room is free.
it("(q) rooms queue off: after a waiting room send is refused, the owner's next waiting line in that chat still runs", async () => {
  expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
  const r = await room("q");
  await r.hold();
  const refusedWords = "ask about the chisel q", nextWords = "ask about the spindle q";
  expect((await r.send({ text: refusedWords, sendId: "typedstop2q-drain-0013" })).body?.queued, "setup: the room was working").toBe(true);
  expect((await r.send({ text: nextWords, sendId: "typedstop2q-drain-0014", responderId: undefined })).body?.queued, "setup: the next line waits behind it").toBe(true);
  expect((await api("PATCH", `/api/bots/${r.pinnedId}`, { hidden: true })).status).toBe(200);
  writeFileSync(gate(), "");
  await expect.poll(() => statusOf("typedstop2q-drain-0013"), { timeout: 20000, message: "setup: the pinned send was refused" }).toBe("refused");
  const lines = () => Number(rowsOf(`SELECT count(*) AS n FROM messages WHERE role='user' AND text='${nextWords}'`)[0]?.n ?? 0);
  for (const until = Date.now() + 20000; !lines() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250));
  await new Promise(resolve => setTimeout(resolve, 4000));
  expect({ next: statusOf("typedstop2q-drain-0014"), lines: lines(), refusedLines: Number(rowsOf(`SELECT count(*) AS n FROM messages WHERE role='user' AND text='${refusedWords}'`)[0]?.n ?? 0) },
    JSON.stringify(rowsOf("SELECT kind, status FROM turn_cleanup_owed WHERE status='pending'"))).toEqual({ next: expect.stringMatching(/^(started|delivered)$/), lines: 1, refusedLines: 0 });
}, 120000);
