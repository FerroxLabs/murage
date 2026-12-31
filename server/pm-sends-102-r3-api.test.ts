// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.2 pre-release, owner sends, round 3 (Astra r2), through the real server:
//   B a restored room request is held: a lost-ack retry of its id is not admitted, only Send again with the current token
//   C a Send again token from before a later restore is rejected with the held chip
//   D Send again on a busy channel with roomsQueue off really releases the held chip
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { neutralizeRestoredSends } from "./send-store.ts";
import { prepareProjectTablesForRestore } from "./project-tables.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

function harness(features: string) {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const start = async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      const { applyProviderBankFenceMessage } = await import(${JSON.stringify(new URL("./provider-bank-fence.ts", import.meta.url).href)});
      let held = false;
      setInterval(() => {
        const next = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "pause"));
        if (held === next) return;
        applyProviderBankFenceMessage({ type: "murage:provider-bank-fence", held: next });
        held = next;
        fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, "ready"), String(held));
      }, 20).unref();
      cfg.instances.hold.environment.FAKE_CLAUDE_DUMP_LOG = path.join(process.env.MURAGE_DATA_DIR, "starts");
      cfg.features={...(cfg.features??{}),${features}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  const makeRoom = async (second = false) => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name: "Heldlead", modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const memberIds = [bot.id];
    if (second) {
      const other = await api("POST", "/api/bots", { name: "Garden", modelSelection: { instanceId: "hold", model: models[0].id } });
      expect(other.status).toBe(201);
      memberIds.push(other.body.bot.id);
    }
    const room = await api("POST", "/api/groups", { name: "Held room", memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(room.status).toBe(201);
    return room.body.group as { id: string; threadId: string; memberIds: string[] };
  };
  const heldLead = (needle: string): number | undefined => {
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    if (!existsSync(dumpFile)) return undefined;
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
    return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  };
  const busyRoom = async (label = "lead holds the room", second = false) => {
    const room = await makeRoom(second);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: label })).status).toBe(202);
    await expect.poll(() => heldLead(label), { timeout: 20000 }).toEqual(expect.any(Number));
    return room;
  };
  /** What a restore does to the waiting work (project-tables.ts prepareProjectTablesForRestore + send-store neutralizeRestoredSends). */
  const restore = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    db.exec("PRAGMA busy_timeout=10000");
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare(`UPDATE room_requests SET state='expired', outcome_note='restored', finished_at=?, waiting_since=NULL WHERE state IN ('queued','running','waiting_owner','waiting_bot') AND verb='owner_send' AND send_id IS NOT NULL`).run(Date.now());
      neutralizeRestoredSends(db);
      db.exec("COMMIT");
    } finally { db.close(); }
  };
  /** The real restore preparation (project-tables.ts) over a terminal request whose chip never persisted. */
  const failWithoutChipThenRestore = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    db.exec("PRAGMA busy_timeout=10000");
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE room_requests SET state='failed', finished_at=?, waiting_since=NULL WHERE verb='owner_send' AND state='queued'").run(Date.now());
      prepareProjectTablesForRestore(db, { groups: [], botIds: new Set(), now: Date.now() } as never);
      neutralizeRestoredSends(db);
      db.exec("COMMIT");
    } finally { db.close(); }
  };
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };
  const chip = (sendId: string) => sql<{ status: string; restore_held: number; restore_gen: string | null }>("SELECT status, restore_held, restore_gen FROM owner_sends WHERE send_id=?", sendId)[0];
  const receipt = (sendId: string) => sql<{ attempt_id: string; revision: number; phase: string; terminal_outcome: string }>("SELECT attempt_id,revision,phase,terminal_outcome FROM send_attempts WHERE send_id=?", sendId)[0];
  const transcript = (threadId: string) => sql("SELECT id,json FROM messages WHERE thread_id=? ORDER BY rowid", threadId);
  const file = (name: string) => join(fixture.info.dataDir, name);
  const pause = async (held: boolean) => {
    if (held) writeFileSync(file("pause"), ""); else rmSync(file("pause"));
    await expect.poll(() => existsSync(file("ready")) && readFileSync(file("ready"), "utf8")).toBe(String(held));
  };
  const waiting = (thread: string) => readFileSync(fixture.info.logPath, "utf8").includes("owner turn waits thread=" + thread);
  const starts = (text: string) => readFileSync(file("starts"), "utf8").split("\n").filter(line => line.includes(text)).length;
  return { heldLead, starts, pause, waiting, receipt, transcript, api, start, stop: async () => { await fixture?.close(); }, busyRoom, restore, failWithoutChipThenRestore, sql, chip };
}

posixOnly("B+C restored room requests (roomsQueue on)", () => {
  const h = harness("roomsQueue:true");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("a lost-ack retry of a restored room request is held; only Send again with the current token re-admits, and a later restore stales it", async () => {
    const room = await h.busyRoom();
    const body = { text: "words for the room", sendId: "r3_room_send_123456" };
    const queued = await h.api("POST", `/api/groups/${room.id}/messages`, body);
    expect(queued.status).toBe(202);
    expect(queued.body.queued).toBe(true);
    // The setup send now also gets a durable server id (93d7064b43). Verify its single completed root alongside the retry under test.
    const requests = () => {
      const rows = h.sql<{ send_id: string; state: string; outcome_note: string | null }>("SELECT send_id, state, outcome_note FROM room_requests WHERE group_id=? AND verb='owner_send' AND send_id IS NOT NULL ORDER BY rowid", room.id);
      const [lead, ...retries] = rows;
      expect(lead).toMatchObject({ send_id: expect.stringMatching(/^srv-/), state: "done" });
      expect(retries.every(row => row.send_id === body.sendId)).toBe(true);
      return retries.map(({ state, outcome_note }) => ({ state, outcome_note }));
    };
    expect(requests().map((r) => r.state)).toEqual(["queued"]);

    h.restore(); // the backup restore expires the waiting request
    expect(requests()).toEqual([{ state: "expired", outcome_note: "restored" }]);

    // the lost-ack retry (same id, no resend): held, no new request, no transcript line
    const retry = await h.api("POST", `/api/groups/${room.id}/messages`, body);
    expect(retry.status).toBe(202);
    expect(retry.body).toMatchObject({ queued: true, held: true });
    const retainedReceipt = h.receipt(body.sendId)!;
    expect(retainedReceipt.phase).toBe("terminal");
    expect(requests()).toHaveLength(1);
    const chipRow = h.chip(body.sendId)!;
    expect(chipRow).toMatchObject({ status: "refused", restore_held: 1 });
    const token = chipRow.restore_gen!;
    expect(token).toBeTruthy();

    const transcriptBefore = h.transcript(room.threadId);
    // MAIN RULING 1115-PMSENDS-R2 item 2: every explicit press has a stable current-client actionId.
    // resend without a token, or with a guess: still held
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "room-press-1" })).body.held).toBe(true);
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "room-press-1", restoreGen: "guess" })).body.held).toBe(true);
    expect(requests()).toHaveLength(1);

    // the owner's Send again with the chip's token: a new attempt
    const again = await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "room-press-1", restoreGen: token });
    expect(again.status).toBe(202);
    expect(again.body.held).toBeUndefined();
    expect(again.body.queued).toBe(true);
    expect(requests().map((r) => r.state)).toEqual(["expired", "queued"]);

    // a second restore expires that attempt too; an automatic retry carrying the first press is stale
    h.restore();
    const stale = await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "room-press-1", restoreGen: token });
    expect(stale.body).toMatchObject({ queued: true, held: true });
    expect(requests().map((r) => r.state)).toEqual(["expired", "expired"]);
    const fresh = h.chip(body.sendId)!;
    expect(fresh).toMatchObject({ status: "refused", restore_held: 1 });
    expect(fresh.restore_gen).not.toBe(token);
    const second = await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "room-press-2", restoreGen: fresh.restore_gen });
    expect(second.body.held).toBeUndefined();
    expect(requests().map((r) => r.state)).toEqual(["expired", "expired", "queued"]);
    expect(h.receipt(body.sendId)).toEqual(retainedReceipt);
    // MAIN RULING 1115-PMSENDS-R2 item 2: room requests retain the original and identify each fresh queued replacement exactly.
    expect(again.body.queueId).not.toBe(queued.body.queueId);
    expect(second.body.queueId).not.toBe(again.body.queueId);
    expect(h.sql("SELECT id,state FROM room_requests WHERE verb='owner_send' AND send_id=? ORDER BY rowid", body.sendId)).toEqual([
      { id: queued.body.queueId, state: "expired" }, { id: again.body.queueId, state: "expired" }, { id: second.body.queueId, state: "queued" },
    ]);
    expect(h.transcript(room.threadId)).toEqual(transcriptBefore);
  }, 120000);
});

posixOnly("D busy channel with roomsQueue off", () => {
  const h = harness("roomsQueue:false");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("Send again with the chip's token releases the held chip into the queue; a stale token does not", async () => {
    const room = await h.busyRoom();
    const body = { text: "waits in the fallback queue", sendId: "r3_fallback_123456" };
    const queued = await h.api("POST", `/api/groups/${room.id}/messages`, body);
    expect(queued.status).toBe(202);
    expect(queued.body.queued).toBe(true);
    expect(h.chip(body.sendId)).toMatchObject({ status: "queued", restore_held: 0 });

    h.restore();
    const held = h.chip(body.sendId)!;
    expect(held).toMatchObject({ status: "refused", restore_held: 1 });
    const first = held.restore_gen!;

    expect((await h.api("POST", `/api/groups/${room.id}/messages`, body)).body.held).toBe(true);
    const retainedReceipt = h.receipt(body.sendId)!;
    const transcriptBefore = h.transcript(room.threadId);
    h.restore(); // a second restore before the owner pressed anything: the first token is stale
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "fallback-press-1", restoreGen: first })).body.held).toBe(true);
    expect(h.chip(body.sendId)).toMatchObject({ status: "refused", restore_held: 1 });

    const current = h.chip(body.sendId)!.restore_gen!;
    const released = await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId: "fallback-press-2", restoreGen: current });
    expect(released.status).toBe(202);
    expect(released.body.held).toBeUndefined();
    expect(released.body.queued).toBe(true);
    // MAIN RULING 1115-PMSENDS-R2 item 2: retained original plus an exact fresh replacement.
    expect(h.chip(body.sendId)).toMatchObject({ status: "refused", restore_held: 1 });
    expect(h.receipt(body.sendId)).toEqual(retainedReceipt);
    expect(h.chip("r-fallback-press-2")).toMatchObject({ status: "queued", restore_held: 0 });
    expect(h.transcript(room.threadId)).toEqual(transcriptBefore);
  }, 120000);

  // q1026-typedstop2 ASTRA r11 High: a restore token releases its held chip once. The composer mints a new action id per press, so a
  // second press with the same token and a retry of the first answer with the first press's replacement; one send waits, not two.
  it("two Send again presses with the same restore token release the held chip once", async () => {
    const room = await h.busyRoom();
    const body = { text: "released once from the fallback queue", sendId: "r3_fallback_twice_1" };
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, body)).status).toBe(202);
    h.restore();
    const token = h.chip(body.sendId)!.restore_gen!;
    const press = (actionId: string) => h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, actionId, restoreGen: token });
    const first = await press("fallback-twice-1");
    const second = await press("fallback-twice-2");
    const retry = await press("fallback-twice-1");
    // the receipt-scoped Send again route (send-delivery.ts sendActionRequest) with a third press and the same token runs nothing either
    const held = h.sql<{ attempt_id: string; revision: number; binding_epoch: number }>("SELECT attempt_id,revision,binding_epoch FROM send_attempts WHERE send_id=?", body.sendId)[0]!;
    const viaActions = await h.api("POST", `/api/groups/${room.id}/send-actions`, { contract: 1, kind: "resend", actionId: "fallback-twice-3", threadId: room.threadId,
      sendId: body.sendId, attemptId: held.attempt_id, receiptRevision: held.revision, bindingEpoch: held.binding_epoch, replacementSendId: "r-fallback-twice-3", restoreGen: token, confirmDuplicate: false });
    const waiting = h.sql("SELECT send_id FROM owner_sends WHERE thread_id=? AND status='queued' AND send_id LIKE 'r-fallback-twice-%'", room.threadId);
    expect({
      statuses: [first.status, second.status, retry.status], queued: [first.body.queued, second.body.queued, retry.body.queued],
      oneSend: new Set([first.body.queueId, second.body.queueId, retry.body.queueId]).size, waiting: waiting.length,
      viaActions: [viaActions.status, viaActions.body.code],
    }, JSON.stringify(waiting)).toEqual({ statuses: [202, 202, 202], queued: [true, true, true], oneSend: 1, waiting: 1, viaActions: [409, "stale_action"] });
    // MAIN RULING 1115-PMSENDS-R2 item 2: the refused original is still kept beside its one replacement
    expect(h.chip(body.sendId)).toMatchObject({ status: "refused", restore_held: 1 });
  }, 120000);
});

posixOnly("r4 a terminal room send with no chip at backup time", () => {
  const h = harness("roomsQueue:true");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("a persisted pre-restore retry of its id is held and gets a restore-held chip, not a new request", async () => {
    const room = await h.busyRoom();
    const body = { text: "words with no chip yet", sendId: "r4_nochip_123456" };
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, body)).status).toBe(202);
    h.failWithoutChipThenRestore();
    expect(h.chip(body.sendId)).toBeUndefined();
    const retry = await h.api("POST", `/api/groups/${room.id}/messages`, body);
    expect(retry.body).toMatchObject({ queued: true, held: true });
    expect(h.sql("SELECT 1 FROM room_requests WHERE verb='owner_send' AND send_id=?", body.sendId)).toHaveLength(1);
    const held = h.chip(body.sendId)!;
    expect(held).toMatchObject({ status: "refused", restore_held: 1 });
    const again = await h.api("POST", `/api/groups/${room.id}/messages`, { ...body, resend: true, restoreGen: held.restore_gen });
    expect(again.body.held).toBeUndefined();
  }, 120000);
});

posixOnly("Room presses", () => {
  const h = harness("roomsQueue:true");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it.each(["action", "message", "idle"])("returns one result with %s first", async order => {
    const label = "lead working " + order;
    const room = await h.busyRoom(label);
    const base = `/api/groups/${room.id}`;
    const text = "read the planting plan " + order, sendId = "garden-plan-" + order;
    const send = (body: object) => h.api("POST", base + "/messages", { text, sendId, ...body });
    expect((await send({})).body.queued).toBe(true);
    h.restore();
    expect((await send({})).body.held).toBe(true);
    const restoreGen = h.chip(sendId)!.restore_gen;
    const old = h.sql<{ attempt_id: string; revision: number; binding_epoch: number }>("SELECT * FROM send_attempts WHERE send_id=?", sendId)[0]!;
    const press = () => send({ resend: true, actionId: "garden-msg-" + order, restoreGen });
    const action = (id = "garden-act-" + order) => h.api("POST", base + "/send-actions", { contract: 1, kind: "resend", actionId: id,
      threadId: room.threadId, sendId, attemptId: old.attempt_id, receiptRevision: old.revision, bindingEpoch: old.binding_epoch,
      replacementSendId: "r-" + id, restoreGen, confirmDuplicate: false });
    const release = async () => {
      process.kill(h.heldLead(label)!, "SIGKILL");
      if (order === "idle") await expect.poll(async () => (await h.api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.id === room.id).working, { timeout: 20000 }).toBe(false);
    };
    if (order === "idle") await release();
    if (order === "action") await h.pause(true);
    const pending = press();
    if (order === "action") await expect.poll(() => h.waiting(room.threadId)).toBe(true);
    const first = order === "action" ? await action() : await pending;
    if (order === "action") await h.pause(false);
    const second = order === "action" ? await pending : await action();
    expect(first.status).toBe(202);
    const winner = order === "action" ? h.sql<{queue_id: string}>("SELECT queue_id FROM owner_sends WHERE send_id=?", first.body.replacementSendId)[0]!.queue_id
      : first.body.queueId ?? first.body.message.id;
    expect(second.body.queueId ?? second.body.message?.id).toBe(winner);
    expect(second.status).toBe(order === "action" ? 202 : 409);
    const repeat = await action("garden-review-" + order);
    expect(repeat.body.queueId ?? repeat.body.message?.id).toBe(winner);
    const chips = (await h.api("GET", "/api/bots?messages=0")).body.pendingSends?.[room.threadId] ?? [];
    expect(chips.map((chip: any) => chip.queueId)).toEqual(order === "idle" ? [] : [winner]);
    if (order !== "idle") await release();
    await expect.poll(() => h.starts(text), { timeout: 20000 }).toBe(1);
    expect(h.sql("SELECT id FROM messages WHERE thread_id=? AND role='user' AND text=?", room.threadId, text)).toHaveLength(1);
    expect(h.sql("SELECT id FROM room_requests WHERE group_id=? AND state='queued' AND payload_text=?", room.id, text)).toEqual([]);
    expect(h.sql("SELECT seq FROM owner_sends WHERE thread_id=? AND status='queued' AND text=?", room.threadId, text)).toEqual([]);
  }, 120000);
  it.each(["messages", "send-actions"])("keeps the original recipient through %s", async route => {
    const room = await h.busyRoom("lead reviewing " + route, true);
    const responderId = room.memberIds[1]!, sendId = "garden-member-" + route, text = "read the planting map " + route;
    const base = `/api/groups/${room.id}`;
    const send = (body: object) => h.api("POST", base + "/messages", { text, sendId, responderId, ...body });
    expect((await send({})).body.queued).toBe(true);
    h.restore();
    expect((await send({})).body.held).toBe(true);
    const restoreGen = h.chip(sendId)!.restore_gen, actionId = "garden-recipient-" + route;
    const old = h.sql<{ attempt_id: string; revision: number; binding_epoch: number }>("SELECT * FROM send_attempts WHERE send_id=?", sendId)[0]!;
    if (route === "messages") await h.pause(true);
    const pending = route === "messages" ? send({ resend: true, actionId, restoreGen }) : undefined;
    try {
      if (pending) await expect.poll(() => h.waiting(room.threadId)).toBe(true);
      expect((await h.api("PATCH", `/api/bots/${responderId}`, { hidden: true })).status).toBe(200);
    } finally { if (pending) await h.pause(false); }
    const answer = await (pending ?? h.api("POST", base + "/send-actions", { contract: 1, kind: "resend", actionId,
      threadId: room.threadId, sendId, attemptId: old.attempt_id, receiptRevision: old.revision, bindingEpoch: old.binding_epoch,
      replacementSendId: "r-" + actionId, restoreGen, confirmDuplicate: false }));
    expect(answer.status).toBe(409);
    expect(h.chip(sendId)?.restore_gen).toBe(restoreGen);
    expect(h.starts(text)).toBe(0);
    expect(h.sql("SELECT id FROM room_requests WHERE group_id=? AND state='queued' AND payload_text=?", room.id, text)).toEqual([]);
  }, 120000);
  it("keeps a restored request waiting before the notice appears", async () => {
    const room = await h.busyRoom("lead reviewing the plan");
    const base = `/api/groups/${room.id}`, sendId = "garden-restore-check";
    const first = await h.api("POST", base + "/messages", { text: "read the closing notes", sendId });
    expect(first.body.queued).toBe(true);
    h.restore();
    expect(h.chip(sendId)).toBeUndefined();
    const retry = await h.api("POST", base + "/requests/" + first.body.queueId + "/retry", {});
    expect(retry.status).toBe(409);
    expect(h.sql("SELECT id FROM room_requests WHERE group_id=? AND state='queued'", room.id)).toEqual([]);
  }, 120000);
  it("leaves another conversation running", async () => {
    const first = await h.busyRoom("lead reviewing the first page");
    const label = "lead reviewing the other page", text = "continue with the other page";
    const other = await h.busyRoom(label);
    const pid = h.heldLead(label)!;
    const queued = await h.api("POST", `/api/groups/${other.id}/messages`, { text, sendId: "garden-other-page" });
    expect(queued.body.queued).toBe(true);
    const stop = await h.api("POST", `/api/bots/${first.memberIds[0]}/interrupt`, { all: true });
    expect(stop.body).toMatchObject({ stopped: 1, unconfirmed: 0 });
    expect(h.sql("SELECT state FROM room_requests WHERE id=?", queued.body.queueId)).toEqual([{ state: "queued" }]);
    process.kill(pid, "SIGKILL");
    await expect.poll(() => h.starts(text), { timeout: 20000 }).toBe(1);
  }, 120000);
});
