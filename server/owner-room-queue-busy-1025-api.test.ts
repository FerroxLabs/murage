// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (FRICTION P5 / F39), the WORKING room (the usual moment an owner sends into a room), on a booted server while
// another connection holds the write lock (W-S5-ROOM in owner-actions-busy-queue-1025-api.test.ts covers the idle room):
// W-S5-RQ  roomsQueue on: the owner's message waits as a room request (insertRoomRequest); accepted, the request is in messages.db.
// W-S5-FQ  roomsQueue off: the fallback queue (queueChannelMessage, one transaction); accepted, the queued chip is in messages.db.
// Base: the lock bounced the owner with 503 (DATABASE_BUSY / notRecorded) and nothing was queued.
// DESIGN-SENDID-1025 W3/W4: the same sends WITHOUT a sendId wait in the same line and add exactly the rows their id-given siblings add.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
import { ownConnection } from "./testing/own-connection.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

function harness(features: string, seam = "") {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  /** The same request on a connection of its own (own-connection.ts: never a pooled socket the server may close as it arrives). */
  const apiOwnConnection = (method: string, path: string, body?: unknown) => ownConnection(`${fixture.info.url}${path}`, method, headers, body);
  const start = async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      instrumentationSource: seam + `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      cfg.features={...(cfg.features??{}),${features}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  const heldLead = (needle: string): number | undefined => {
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    if (!existsSync(dumpFile)) return undefined;
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
    return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  };
  // Every room's lead gets words of its own: the hang engine's dump file is one per data dir, so a second room's wait on shared words matched the
  // FIRST room's dump at once, and the test took its lock while the new lead's turn was still being set up (W3/W4 resets, q1025-sendid-build-r4).
  let rooms = 0;
  /** A room whose one member is mid-turn (the engine hangs), so the owner's next message waits in the room's queue. */
  const busyRoom = async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name: "Busylead", modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: "Busy room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const leadWords = `lead holds the room ${++rooms}`;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: leadWords })).status).toBe(202);
    await expect.poll(() => heldLead(leadWords), { timeout: 20000 }).toEqual(expect.any(Number));
    return room;
  };
  const dbPath = () => join(fixture.info.dataDir, "messages.db");
  /** Another writer (a routine runner, a second process) holds the write lock for holdMs while `send` runs. */
  const underLock = async <T,>(holdMs: number, send: () => Promise<T>): Promise<T> => {
    const holder = new DatabaseSync(dbPath());
    holder.exec("PRAGMA busy_timeout=10000");
    holder.exec("BEGIN IMMEDIATE");
    const released = new Promise<void>(resolve => setTimeout(() => { holder.exec("COMMIT"); holder.close(); resolve(); }, holdMs));
    try { return await send(); } finally { await released; }
  };
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(dbPath(), { readOnly: true });
    try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };
  /** True when the server's event loop does not answer within ms (it is inside a synchronous busy wait). */
  /** Durable acceptances of a room (user lines, owner_sends rows, owner_send requests), as counts. */
  const stored = (room: { id: string; threadId: string }) => {
    const count = (query: string, id: string) => Number(sql<{ n: number }>(query, id)[0].n);
    return { lines: count("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user'", room.threadId), sends: count("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?", room.threadId),
      requests: count("SELECT COUNT(*) AS n FROM room_requests WHERE verb='owner_send' AND group_id=?", room.id) };
  };
  const loopBlocked = async (ms: number): Promise<boolean> => {
    const answered = fetch(`${fixture.info.url}/api/health`).then(() => true, () => true);
    return !(await Promise.race([answered, new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]));
  };
  return { api, apiOwnConnection, start, stop: async () => { await fixture?.close(); }, busyRoom, underLock, sql, stored, heldLead, loopBlocked, dataDir: () => fixture.info.dataDir };
}

posixOnly("W-S5-RQ working room, roomsQueue on", () => {
  const h = harness("roomsQueue:true");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("an owner message to a working room that meets a 4500 ms write lock is accepted and waits as a room request", async () => {
    const room = await h.busyRoom();
    const body = { threadId: room.threadId, text: "fixture busy queue working room words", sendId: "busyqueue-rq-send-01" };
    // 4.5 s, as W-S5-FQ: a 2 s lock is outlasted by one try's own 1 s synchronous waits on some boxes, so a no-retry mutant can pass
    const sent = await h.underLock(4_500, () => h.api("POST", `/api/groups/${room.id}/messages`, body));
    expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode, queued: sent.body?.queued }).toEqual({ status: 202, code: undefined, noticeCode: undefined, queued: true });
    const requests = h.sql<{ payload_text: string; state: string }>("SELECT payload_text, state FROM room_requests WHERE verb='owner_send' AND send_id=?", body.sendId);
    expect(requests).toEqual([{ payload_text: body.text, state: "queued" }]);
  }, 60000);

  it("W3 an owner message WITHOUT a sendId to a working room that meets a 4500 ms write lock adds the rows its sibling adds", async () => {
    const room = await h.busyRoom();
    const before = h.stored(room);
    const sent = await h.underLock(4_500, () => h.apiOwnConnection("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "fixture sendid working room words" }));
    const after = h.stored(room);
    const added = { lines: after.lines - before.lines, sends: after.sends - before.sends, requests: after.requests - before.requests };
    expect({ stored: added, status: sent.status }).toEqual({ stored: { lines: 0, sends: 0, requests: 1 }, status: 202 });
  }, 60000);
});

posixOnly("W-S5-FQ working room, roomsQueue off (fallback queue)", () => {
  const h = harness("roomsQueue:false");
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("an owner message to a working room that meets a 4500 ms write lock is accepted into the fallback queue", async () => {
    const room = await h.busyRoom();
    const body = { threadId: room.threadId, text: "fixture busy queue fallback words", sendId: "busyqueue-fq-send-01" };
    const sent = await h.underLock(4_500, () => h.api("POST", `/api/groups/${room.id}/messages`, body));
    expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode, queued: sent.body?.queued }).toEqual({ status: 202, code: undefined, noticeCode: undefined, queued: true });
    const chips = h.sql<{ status: string; text: string }>("SELECT status, text FROM owner_sends WHERE send_id=?", body.sendId);
    expect(chips).toEqual([{ status: "queued", text: body.text }]);
  }, 60000);

  it("W4 an owner message WITHOUT a sendId to a working room that meets a 4500 ms write lock adds the rows its sibling adds", async () => {
    const room = await h.busyRoom();
    const before = h.stored(room);
    const sent = await h.underLock(4_500, () => h.apiOwnConnection("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "fixture sendid fallback words" }));
    const after = h.stored(room);
    const added = { lines: after.lines - before.lines, sends: after.sends - before.sends, requests: after.requests - before.requests };
    expect({ stored: added, status: sent.status }).toEqual({ stored: { lines: 0, sends: 1, requests: 0 }, status: 202 });
  }, 60000);
});

// DESIGN-BUSYQUEUE-1025 R3 (W-R3): the room dispatcher starts a queued owner request and the start meets a lock another writer holds.
// The seam takes a REAL BEGIN IMMEDIATE on a second connection right after the commit that marks the request running, so startGroupTurn's
// own write in startOwnerSend (index.ts) meets SQLITE_BUSY. Base: the catch closes the request failed "could not start" (a refused chip)
// and the words never reach the engine. Fixed: the request goes back to queued (a move owed in lock-wait.ts) and runs after the release.
posixOnly("W-R3 working room, roomsQueue on, lock at the dispatcher's start", () => {
  const h = harness("roomsQueue:true", LOCK_AFTER_COMMIT_SOURCE);
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("a queued owner request whose dispatcher start meets a 4500 ms lock runs after the release and is never failed", async () => {
    const room = await h.busyRoom();
    const lead = h.heldLead("lead holds the room")!;
    const body = { threadId: room.threadId, text: "fixture r3 dispatcher start words", sendId: "busyqueue-r3-send-01" };
    const sent = await h.api("POST", `/api/groups/${room.id}/messages`, body);
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    const states = () => h.sql<{ state: string }>("SELECT state FROM room_requests WHERE verb='owner_send' AND send_id=?", body.sendId).map(row => row.state);
    expect(states()).toEqual(["queued"]);
    armLockAfterCommit(h.dataDir(), "UPDATE room_requests SET state='running'", 4_500, "W-R3");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL"); // the lead's turn ends, so the dispatcher starts the queued request
    // the seam really fired at the dispatcher's start (a GREEN can never come from a missed lock)
    await expect.poll(() => lockAfterCommitLog(h.dataDir()), { timeout: 20000, interval: 100 }).toContain("taken W-R3");
    const seen = new Set<string>();
    const outcome = () => { for (const state of states()) seen.add(state); return { ran: h.heldLead(body.text) !== undefined, failed: seen.has("failed") }; };
    await expect.poll(outcome, { timeout: 20000, interval: 200 }).toEqual({ ran: true, failed: false });
    expect(lockAfterCommitLog(h.dataDir())).toContain("released W-R3"); // it ran AFTER the release, not beside the lock
  }, 90000);
});

// W-R3-order (R3 keeps the owner's order): while the first request's move back to queued is owed (it is still 'running'), a second owner
// message must queue behind it and the dispatcher must start nothing ahead of it. The lock is held by a worker thread and released while the
// server is blocked in the SECOND send's busy wait, so the second send's write is the first to commit after the release (before the owed move's
// next look). Base of the race: the second send started directly (route) or was started by the dispatcher while the first was still owed.
posixOnly("W-R3-order working room, roomsQueue on, a second send while the first one's requeue is owed", () => {
  const h = harness("roomsQueue:true", LOCK_AFTER_COMMIT_SOURCE);
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("the second owner message waits behind the first, which runs first", async () => {
    const room = await h.busyRoom();
    const lead = h.heldLead("lead holds the room")!;
    const first = { threadId: room.threadId, text: "fixture r3 order first words", sendId: "busyqueue-r3-order-01" };
    const second = { threadId: room.threadId, text: "fixture r3 order second words", sendId: "busyqueue-r3-order-02" };
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, first)).body?.queued).toBe(true);
    const state = (sendId: string) => h.sql<{ state: string }>("SELECT state FROM room_requests WHERE verb='owner_send' AND send_id=?", sendId).map(row => row.state).join(",");
    armLockAfterCommit(h.dataDir(), "UPDATE room_requests SET state='running'", 0, "W-R3-order");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL"); // the lead's turn ends, so the dispatcher starts the first request and meets the lock
    await expect.poll(() => lockAfterCommitLog(h.dataDir()), { timeout: 20000, interval: 50 }).toContain("taken W-R3-order");
    // the first start's busy wait is over (the server answers again) and its move back to queued is owed: the row is still running
    await expect.poll(async () => !(await h.loopBlocked(400)) && state(first.sendId), { timeout: 20000, interval: 100 }).toBe("running");
    const sentSecond = h.api("POST", `/api/groups/${room.id}/messages`, second);
    let blocked = false;
    for (let look = 0; look < 100 && !blocked; look++) blocked = await h.loopBlocked(400);
    expect(blocked).toBe(true); // the second send is inside its busy wait on the held lock
    releaseLockAfterCommit(h.dataDir(), "W-R3-order");
    // the engine holds the first message's turn (hang mode); the second waits queued behind it, never started ahead of it
    await expect.poll(() => ({ firstRan: h.heldLead(first.text) !== undefined, second: state(second.sendId) }), { timeout: 20000, interval: 200 }).toEqual({ firstRan: true, second: "queued" });
    expect({ status: (await sentSecond).status, released: lockAfterCommitLog(h.dataDir()).includes("released W-R3-order") }).toEqual({ status: 202, released: true });
  }, 90000);
});
