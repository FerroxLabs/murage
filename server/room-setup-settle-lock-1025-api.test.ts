// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-settlecrash, on a booted server: another writer (a routine runner, a second process) takes the messages.db write lock while a
// room turn is being set up. The setup fails under the lock and its catch settles the turn (index.ts room-setup -> recordMemorySettlement).
// Base: the settlement's own write met the same lock and threw out of the catch, an unhandledRejection, and the whole server exited (code 1).
// Fixed (MAIN-RULING :14125 option A): the catch waits out the lock in the owner write line, then runs once: the server keeps running, the
// settlement is written and the owner sees the failure card, both after the release (never lost, never a crash).
// SC6 (ASTRA :14167): another writer takes the lock back the moment the failure handling's first write after the release commits. Base
// c8f0359141 waited with an empty write, which let the lock go before the card was written: the card met the new lock and was lost (logged).
// Fixed: the handling runs inside the transaction that won the lock, so the lock comes back only after the card is written.
// SC7 (ASTRA :14190, MAIN-RULING :14193): the lock is held past the owner line's 30 s budget, so the failure handling runs on the timeout path,
// outside any transaction, while the lock is still held. Base 672c5b08d2 wrote the card there directly: it met the lock and was lost (logged).
// Fixed: on that path the card waits its own turn in the same owner write line and is written once the lock is released.
// SC8/SC9 (ASTRA precheck r6, ASTRA :14214 carried High): an owner send pinned to the member, which only the fallback queue's dispatch binds
// (roomsQueue off: index.ts drainQueuedChannelSends -> startGroupTurn sendBinding), is settled when its room turn ends. Base settled it directly
// under a lock another writer still held: the settle threw out of the turn's end (SC8: the setup's finally, so the rest of that cleanup was
// skipped; SC9: finish(), after it latched done, so the turn's promise never resolved) and the send stayed open for good.
// Fixed (one helper, settleRoomSendAttempts): a settle that meets a held lock waits in the owner write line and the turn's end goes on.
// SC10 (MAIN-RULING :14249, D-r7-3): that waited settle owes the generation's cleanup (its release among it) after the turn's end has already
// flushed it, so f6e535a5d3 left it pending and the room's queue never started the owner's next words. Fixed: the waited settle flushes it.
// SC10 also needs the room request's own end (MAIN-RULING :14298): it met the same lock and threw out of the turn's end after it had let its
// claim go in memory, so the room stayed busy. Fixed: the end keeps its id and claim until its write commits, waiting in the owner write line.
// SC12 (MAIN-RULING :14298 (2)): the speech stop at that turn's end closes the thread's speech until its recovery commits; an owner send in
// that moment was answered 409 with the send-id-clash text. Fixed: the send waits the recovery out in the owner write line and goes through.
// SC13: the same for words with no send id sent right after the release (one try, sent again only because nothing of them was recorded).
// SC14 (MAIN-RULING :14355 (1)): a refusal of a send on the busy room's fallback queue is worded by its cause. e7106ccc39 answered every 409
// there (here a Send again whose press carries a stop token the send never had: stale_action) with the send-id-clash text; now it goes out as it is.
// SC16 (ASTRA :14397, MAIN-RULING :14398): a Stop's turn end meets the lock, so its request end waits in the owner line, and the engine's
// close comes during that wait. 9c97294348 parked the claim for the pending stop only once the end committed, after the close had come
// and gone, so nothing released it and the room never started the owner's next words. Fixed (index.ts settleRoomTurnRequest): it is handed over at once.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("SC1 a write lock during a room turn's setup", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const dbPath = () => join(fixture.info.dataDir, "messages.db");
  const failureCards = (threadId: string) => {
    const db = new DatabaseSync(dbPath(), { readOnly: true });
    try { return (db.prepare("SELECT json_extract(json,'$.tool.name') AS name FROM messages WHERE thread_id=? AND role='bot' AND kind='activity' AND json_extract(json,'$.tool.ok')=0 ORDER BY rowid").all(threadId) as { name: string }[]).map(row => row.name); }
    finally { db.close(); }
  };
  const turnRows = (threadId: string) => {
    const db = new DatabaseSync(dbPath(), { readOnly: true });
    try { return db.prepare("SELECT turn_id, outcome FROM memory_sources WHERE thread_id=? AND kind='turn' ORDER BY rowid").all(threadId) as { turn_id: string; outcome: string }[]; }
    finally { db.close(); }
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      instrumentationSource: `${LOCK_AFTER_COMMIT_SOURCE}
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  const roomWithLead = async (name: string, roomName: string) => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: roomName, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    return made.body.group as { id: string; threadId: string };
  };
  const serverUp = async () => {
    // on a connection of its own (a pooled socket the server closed while the lock was held fails as if refused); a server that fell over answers 0
    const health = await new Promise<number>(resolve => { get(`${fixture.info.url}/api/health`, { agent: false }, response => { response.resume(); resolve(response.statusCode ?? 0); }).on("error", () => resolve(0)); });
    return { exitCode: fixture.child.exitCode, signal: fixture.child.signalCode, health };
  };

  it("the server keeps running, and the room turn's setup-failed settlement and failure card are written after the lock is released", async () => {
    const room = await roomWithLead("Setuplead", "Setup room");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "fixture setup lock lead words" })).status).toBe(202);
    // the lock is taken at once, while the lead's turn is still being set up, and held until well after its setup failed and its catch ran
    // (9 s: past every 1 s busy wait of the setup; a shorter hold could end before the catch, which then never meets the lock)
    const holder = new DatabaseSync(dbPath());
    holder.exec("PRAGMA busy_timeout=10000");
    holder.exec("BEGIN IMMEDIATE");
    await new Promise(resolve => setTimeout(resolve, 9_000));
    holder.exec("COMMIT");
    holder.close();
    expect(await serverUp()).toEqual({ exitCode: null, signal: null, health: 200 });
    // the settlement is written by the failure handling once it holds the lock, after the release: never lost
    await expect.poll(() => turnRows(room.threadId).filter(row => row.turn_id.startsWith("room-setup:")).map(row => row.outcome), { timeout: 10_000 }).toEqual(["setup-failed"]);
    // and the owner sees why the reply did not start, once: the member's failure card and Murage's one room line (as for any room setup failure)
    await expect.poll(() => failureCards(room.threadId).length, { timeout: 10_000 }).toBeGreaterThan(1);
    expect(failureCards(room.threadId)).toEqual([expect.stringMatching(/^error: /), expect.stringMatching(/^Setuplead could not answer: /)]);
  }, 60_000);

  it("SC6 a lock taken back right after the failure handling's first write after the release does not lose the failure card", async () => {
    const room = await roomWithLead("Setupnext", "Setup room two");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "fixture setup lock next words" })).status).toBe(202);
    const holder = new DatabaseSync(dbPath());
    holder.exec("PRAGMA busy_timeout=10000");
    holder.exec("BEGIN IMMEDIATE");
    await new Promise(resolve => setTimeout(resolve, 9_000));
    // armed while the failure handling still waits for this lock in the owner write line: the first write transaction that line commits
    // after the release (the handling's own; a background writer committing first does not count) is followed at once by another writer's
    // 1.5 s hold, longer than a write's 1 s busy wait
    armLockAfterCommit(fixture.info.dataDir, "^BEGIN IMMEDIATE$", 1_500, "SC6", "\\bat (async )?(retryWhileBusy|tryUntilDone) ");
    await new Promise(resolve => setTimeout(resolve, 300));
    holder.exec("COMMIT");
    holder.close();
    // the lock really was taken back, and let go
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC6");
    expect(await serverUp()).toEqual({ exitCode: null, signal: null, health: 200 });
    await expect.poll(() => turnRows(room.threadId).filter(row => row.turn_id.startsWith("room-setup:")).map(row => row.outcome), { timeout: 10_000 }).toEqual(["setup-failed"]);
    // the member's failure card is written, not lost to the lock taken back, and the owner sees why, once
    await expect.poll(() => failureCards(room.threadId), { timeout: 10_000 }).toEqual([expect.stringMatching(/^error: /), expect.stringMatching(/^Setupnext could not answer: /)]);
  }, 60_000);

  it("SC7 a lock held past the owner line's 30 s budget does not lose the failure card", async () => {
    const room = await roomWithLead("Setuplong", "Setup room three");
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "fixture setup lock long words" })).status).toBe(202);
    // taken at once, while the lead's turn is being set up (as SC1), and held 45 s: the setup fails under it within 9 s (SC1), its failure handling
    // waits 30 s in the owner write line without winning the lock and then runs outside a transaction while the lock is still held
    const holder = new DatabaseSync(dbPath());
    holder.exec("PRAGMA busy_timeout=10000");
    holder.exec("BEGIN IMMEDIATE");
    await new Promise(resolve => setTimeout(resolve, 45_000));
    holder.exec("COMMIT");
    holder.close();
    expect(await serverUp()).toEqual({ exitCode: null, signal: null, health: 200 });
    await expect.poll(() => turnRows(room.threadId).filter(row => row.turn_id.startsWith("room-setup:")).map(row => row.outcome), { timeout: 10_000 }).toEqual(["setup-failed"]);
    // the member's failure card is written once the lock is released, not lost to the lock that outlasted the wait
    await expect.poll(() => failureCards(room.threadId).filter(name => name.startsWith("error: ")), { timeout: 15_000 }).toHaveLength(1);
    await expect.poll(() => failureCards(room.threadId), { timeout: 10_000 }).toEqual([expect.stringMatching(/^error: /), expect.stringMatching(/^Setuplong could not answer: /)]);
    // and it was the 30 s timeout path that wrote it (the handling did not win the lock in the owner line), not a late win after the release
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`room setup failure handling on thread ${room.threadId} did not win the write lock`);
  }, 120_000);
});

posixOnly("SC8/SC9 a pinned owner send from the fallback queue settled under a lock another writer holds", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };
  const replyGate = () => join(fixture.info.dataDir, "sc8-reply-gate");
  // every engine turn in this server, in order (one latest-turn file is rewritten by every room's turn, so a later turn could hide this one)
  const heldLead = (needle: string): boolean => {
    const dumps = join(fixture.info.dataDir, "fake-claude-dumps.jsonl");
    return existsSync(dumps) && readFileSync(dumps, "utf8").split("\n").filter(Boolean)
      .some(line => JSON.stringify((JSON.parse(line) as { prompt: unknown }).prompt).includes(needle));
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      instrumentationSource: `${LOCK_AFTER_COMMIT_SOURCE}
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_REPLY_GATE:path.join(process.env.MURAGE_DATA_DIR,'sc8-reply-gate'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(process.env.MURAGE_DATA_DIR,'fake-claude-dumps.jsonl')}};
      cfg.features={...(cfg.features??{}),roomsQueue:false};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  /** A room whose lead's first turn holds it (the engine waits for its reply gate) and an owner send pinned to the lead queued behind it. */
  const pinnedSendQueued = async (name: string, sendId: string) => {
    rmSync(replyGate(), { force: true });
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: `${name} room`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} lead holds the room` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} lead holds the room`), { timeout: 20_000 }).toBe(true);
    const queued = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `fixture ${sendId} queued words`, sendId, responderId: bot.id });
    expect({ status: queued.status, queued: queued.body.queued }).toEqual({ status: 202, queued: true });
    return room;
  };
  const attempt = (threadId: string, sendId: string) => sql<{ phase: string; terminal_outcome: string | null }>("SELECT phase, terminal_outcome FROM send_attempts WHERE thread_id=? AND send_id=?", threadId, sendId);

  it("SC8 a setup that fails under the lock: the send is settled once the lock is released", async () => {
    const sendId = "fixture-sc8-send-01";
    const room = await pinnedSendQueued("Pinsetup", sendId);
    // a REAL lock (held by a worker until released below) lands right after the pinned turn binds the queued send to its generation
    // (index.ts runGroupMemberTurnDispatch, attempts.bind): the rest of that turn's setup fails under it and its finally settles the send
    armLockAfterCommit(fixture.info.dataDir, "^INSERT INTO send_attempt_bindings ", 0, "SC8", "\\bat (async )?runGroupMemberTurnDispatch ");
    await new Promise(resolve => setTimeout(resolve, 300));
    // the first turn replies and ends; the room is free and the fallback queue dispatches the pinned send
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC8");
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes(`could not get ready in ${room.threadId}: database is locked`), { timeout: 30_000, interval: 500 }).toBe(true);
    // the setup's finally has met the held lock by now; then the lock is let go (well inside the owner line's 30 s)
    await new Promise(resolve => setTimeout(resolve, 4_000));
    releaseLockAfterCommit(fixture.info.dataDir, "SC8");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC8");
    expect(fixture.child.exitCode).toBe(null);
    // the owner's send is settled (failed: its turn never started), not left open for good
    await expect.poll(() => attempt(room.threadId, sendId), { timeout: 15_000 }).toEqual([{ phase: "terminal", terminal_outcome: "failed" }]);
  }, 150_000);

  it("SC9 a dispatch failure handled on the 30 s timeout path: finish() settles the send once the lock is released", async () => {
    const sendId = "fixture-sc9-send-01";
    const room = await pinnedSendQueued("Pinend", sendId);
    // the lock lands right after the pinned turn's submission records its invocation: the dispatch fails under it, and its failure handling
    // waits out the owner line's 30 s without winning the lock and runs on the timeout path (as SC7), where finish() settles the send while
    // the lock is still held
    armLockAfterCommit(fixture.info.dataDir, "^UPDATE send_attempt_bindings SET invocation_released", 0, "SC9");
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC9");
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes(`room setup failure handling on thread ${room.threadId} did not win the write lock`), { timeout: 60_000, interval: 500 }).toBe(true);
    // finish() has run under the held lock by now (it follows the failure body at once); then the lock is let go
    await new Promise(resolve => setTimeout(resolve, 4_000));
    releaseLockAfterCommit(fixture.info.dataDir, "SC9");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC9");
    expect(fixture.child.exitCode).toBe(null);
    // the owner's send is settled (failed: the dispatch failed), not left open behind a turn that never ended (base: finish() threw at the
    // settle after latching done, so neither it nor the turn's own finally ever settled it)
    await expect.poll(() => attempt(room.threadId, sendId), { timeout: 15_000 }).toEqual([{ phase: "terminal", terminal_outcome: "failed" }]);
  }, 150_000);
  it("SC10 after the settle waited out the lock, the room takes the owner's next words", async () => {
    const sendId = "fixture-sc10-send-01";
    const room = await pinnedSendQueued("Pinnext", sendId);
    // as SC9: the dispatch fails under a lock held past the owner line's 30 s, so the send's settle waits in the owner line
    armLockAfterCommit(fixture.info.dataDir, "^UPDATE send_attempt_bindings SET invocation_released", 0, "SC10");
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC10");
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes(`room setup failure handling on thread ${room.threadId} did not win the write lock`), { timeout: 60_000, interval: 500 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 4_000));
    releaseLockAfterCommit(fixture.info.dataDir, "SC10");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC10");
    await expect.poll(() => attempt(room.threadId, sendId), { timeout: 15_000 }).toEqual([{ phase: "terminal", terminal_outcome: "failed" }]);
    // the failed turn's own request is ended in the database too (cc748b0479: its end met the lock and threw; the row stayed running)
    await expect.poll(() => sql<{ state: string }>("SELECT state FROM room_requests WHERE target_thread_id=? AND verb='room_turn' AND state NOT IN ('done','failed','cancelled','expired')", room.threadId), { timeout: 15_000 }).toEqual([]);
    // and the cleanup the waited settle owed is flushed: nothing of the send is left owed
    await expect.poll(() => ({ owed: sql<{ kind: string }>("SELECT kind FROM turn_cleanup_owed WHERE thread_id=? AND status='pending'", room.threadId), send: sql<{ cleanup_owed: number }>("SELECT cleanup_owed FROM send_attempts WHERE thread_id=? AND send_id=?", room.threadId, sendId) }), { timeout: 15_000 }).toEqual({ owed: [], send: [{ cleanup_owed: 0 }] });
    // the owner writes again: the room answers it (f6e535a5d3: the cleanup the late settle owed, the release among it, stayed pending after
    // the turn's end had flushed, so the room's queue never let these words start)
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} next words` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} next words`), { timeout: 30_000, interval: 500 }).toBe(true);
    // the failed turn's own end ran to its last step: it did not end as a turn that threw (the speech stop under the lock no longer throws out of it)
    expect(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[room] turn failed on thread=${room.threadId}`))).toEqual([]);
    expect(fixture.child.exitCode).toBe(null);
  }, 180_000);
  it("SC11 a lock held past the settle's own wait in the owner line: the settle waits again, never given up", async () => {
    const sendId = "fixture-sc11-send-01";
    const room = await pinnedSendQueued("Pinlong", sendId);
    armLockAfterCommit(fixture.info.dataDir, "^UPDATE send_attempt_bindings SET invocation_released", 0, "SC11");
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC11");
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes(`room setup failure handling on thread ${room.threadId} did not win the write lock`), { timeout: 60_000, interval: 500 }).toBe(true);
    // the settle has met the lock (finish(), right after the failure body) and waits in the owner line; the lock outlasts that 30 s too
    await new Promise(resolve => setTimeout(resolve, 36_000));
    releaseLockAfterCommit(fixture.info.dataDir, "SC11");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC11");
    // settled once the lock is let go (fb82053737: the owner line's 30 s ran out, the settle was logged and given up, the send open for good)
    await expect.poll(() => attempt(room.threadId, sendId), { timeout: 15_000 }).toEqual([{ phase: "terminal", terminal_outcome: "failed" }]);
    expect(fixture.child.exitCode).toBe(null);
  }, 210_000);
  it("SC12 an owner send that meets the thread's speech recovering after the lock is accepted, not refused", async () => {
    const sendId = "fixture-sc12-send-01";
    const room = await pinnedSendQueued("Pinspeech", sendId);
    // as SC10: the dispatch fails under a lock held past the owner line's 30 s
    armLockAfterCommit(fixture.info.dataDir, "^UPDATE send_attempt_bindings SET invocation_released", 0, "SC12");
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC12");
    // the owner writes again while the lock is held: these words wait in the owner write line, ahead of every write the turn's end will owe
    await new Promise(resolve => setTimeout(resolve, 20_000));
    const next = api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `fixture ${sendId} words during recovery`, sendId: "fixture-sc12-send-02" })
      .catch(error => ({ status: 0, body: { error: String(error) } }));
    // the turn ends under the lock: its speech stop cannot be written, so the thread's speech closes itself until its recovery commits. The
    // lock is let go just after a tick of the speech state's 1 s recovery clock, so the waiting words reach the thread before the next tick
    const speechClosed = () => readFileSync(fixture.info.logPath, "utf8").includes(`speech stop on thread ${room.threadId} waits for the write lock`);
    for (let waited = 0; waited < 26_000 && !speechClosed(); waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 1_300));
    releaseLockAfterCommit(fixture.info.dataDir, "SC12");
    // accepted (cc748b0479: 409 'sendId already belongs to another message', the speech refusal mapped as a send id clash)
    const sent = await next;
    expect({ status: sent.status, error: sent.body.error }).toEqual({ status: 202, error: undefined });
    // and the room answers them once the failed turn's end has been written
    await expect.poll(() => heldLead(`fixture ${sendId} words during recovery`), { timeout: 30_000, interval: 500 }).toBe(true);
    expect(fixture.child.exitCode).toBe(null);
  }, 180_000);
  it("SC13 an owner send with no send id right after the release, while the speech is still recovering, is accepted", async () => {
    const sendId = "fixture-sc13-send-01";
    const room = await pinnedSendQueued("Pinplain", sendId);
    armLockAfterCommit(fixture.info.dataDir, "^UPDATE send_attempt_bindings SET invocation_released", 0, "SC13");
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(replyGate(), "");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC13");
    // as SC12: the turn ends under the lock and the thread's speech closes itself; the lock is let go just after a tick of its recovery clock
    const speechClosed = () => readFileSync(fixture.info.logPath, "utf8").includes(`speech stop on thread ${room.threadId} waits for the write lock`);
    for (let waited = 0; waited < 46_000 && !speechClosed(); waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 1_300));
    releaseLockAfterCommit(fixture.info.dataDir, "SC13");
    const ownerSends = () => sql<{ n: number }>("SELECT count(*) AS n FROM room_requests WHERE target_thread_id=? AND verb='owner_send'", room.threadId)[0]!.n;
    const before = ownerSends();
    // the owner writes at once, with no send id (one try: nothing waits in the owner write line for it)
    const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} plain words` }).catch(error => ({ status: 0, body: { error: String(error) } }));
    expect({ status: sent.status, error: sent.body.error }).toEqual({ status: 202, error: undefined });
    await expect.poll(() => heldLead(`fixture ${sendId} plain words`), { timeout: 30_000, interval: 500 }).toBe(true);
    // accepted once: one new owner send row for the room
    expect(ownerSends() - before).toBe(1);
    // the speech stop met the lock here (the lock was let go only after it had), and the failed turn's own end still ran to its last step:
    // it did not end as a turn that threw
    expect(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[room] turn failed on thread=${room.threadId}`))).toEqual([]);
    expect(fixture.child.exitCode).toBe(null);
  }, 180_000);
  it("SC14 a stale Send again on the busy room's fallback queue is answered by its cause, not as a send id clash", async () => {
    const sendId = "fixture-sc14-send-01";
    rmSync(replyGate(), { force: true });
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const made = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model: models[0].id } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as { id: string };
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      return bot;
    };
    const lead = await made("Stalelead"), pinned = await made("Stalepin");
    const created = await api("POST", "/api/groups", { name: "Stale room", memberIds: [lead.id, pinned.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    // the lead holds the room; words pinned to the other member wait on the fallback queue
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} lead holds the room` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} lead holds the room`), { timeout: 20_000 }).toBe(true);
    const queued = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `fixture ${sendId} pinned words`, sendId, responderId: pinned.id });
    expect({ status: queued.status, queued: queued.body.queued }).toEqual({ status: 202, queued: true });
    // the pinned member is archived while they wait: their words become a refused chip, never started, so no room request holds them
    // (a Send again of the chip is not answered by the durable request check ahead of the fallback queue)
    expect((await api("PATCH", `/api/bots/${pinned.id}`, { hidden: true })).status).toBe(200);
    writeFileSync(replyGate(), "");
    await expect.poll(() => sql<{ status: string }>("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=?", room.threadId, sendId), { timeout: 20_000 }).toEqual([{ status: "refused" }]);
    expect(sql("SELECT id FROM room_requests WHERE target_thread_id=? AND send_id=?", room.threadId, sendId)).toEqual([]);
    // the member is back and the lead holds the room again, so a send now goes to the fallback queue
    expect((await api("PATCH", `/api/bots/${pinned.id}`, { hidden: false })).status).toBe(200);
    rmSync(replyGate(), { force: true });
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} lead holds the room again` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} lead holds the room again`), { timeout: 20_000 }).toBe(true);
    // a Send again of the refused chip whose press carries a stop token the send never had: the resend validation refuses it (stale_action)
    const pressed = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `fixture ${sendId} pinned words`, sendId,
      responderId: pinned.id, resend: true, actionId: "fixture-sc14-press-01", stopGen: "fixture-sc14-stale-token" });
    // e7106ccc39: 409 'sendId already belongs to another message' (every 409 out of the fallback queue mapped as a send id clash)
    expect({ status: pressed.status, error: pressed.body.error }).toEqual({ status: 409, error: "stale_action" });
    writeFileSync(replyGate(), "");
    expect(fixture.child.exitCode).toBe(null);
  }, 150_000);

  it("SC16 a Stop whose close comes while the stopped turn's request end waits out the lock: the room takes the owner's next words", async () => {
    const sendId = "fixture-sc16-send-01";
    rmSync(replyGate(), { force: true });
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name: "Stopclaim", modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: "Stopclaim room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} lead holds the room` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} lead holds the room`), { timeout: 20_000 }).toBe(true);
    // pinned words on the fallback queue (a send the room settles at its turn's end); that turn stays open until it is stopped
    const queued = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `fixture ${sendId} pinned __fixture_hold_authority__`, sendId, responderId: bot.id });
    expect({ status: queued.status, queued: queued.body.queued }).toEqual({ status: 202, queued: true });
    writeFileSync(replyGate(), "");
    await expect.poll(() => heldLead(`fixture ${sendId} pinned __fixture_hold_authority__`), { timeout: 30_000, interval: 500 }).toBe(true);
    // the owner presses Stop: the stopped turn's send settle commits, then another writer takes the lock, so the turn's request end (its
    // claim held until the engine reports the close) waits in the owner line, and the engine's close arrives during that wait
    armLockAfterCommit(fixture.info.dataDir, "^(INSERT|UPDATE|DELETE|REPLACE) ", 0, "SC16", "\\bat (async )?stopRoomTurn ");
    await new Promise(resolve => setTimeout(resolve, 300));
    const stopped = api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000 }).toContain("taken SC16");
    // held well past the end's first try and the engine's close (measured on 2d6f841b28: the end waits about 5 s after the lock is taken,
    // the close comes about 1 s later)
    await new Promise(resolve => setTimeout(resolve, 20_000));
    releaseLockAfterCommit(fixture.info.dataDir, "SC16");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10_000 }).toContain("released SC16");
    expect((await stopped).status).toBe(200);
    await expect.poll(() => sql<{ state: string }>("SELECT state FROM room_requests WHERE target_thread_id=? AND verb='room_turn' AND state NOT IN ('done','failed','cancelled','expired')", room.threadId), { timeout: 15_000 }).toEqual([]);
    // the owner writes again: the room answers it (without the handoff, the claim was parked for a close that had already come and gone)
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `fixture ${sendId} next words` })).status).toBe(202);
    await expect.poll(() => heldLead(`fixture ${sendId} next words`), { timeout: 30_000, interval: 500 }).toBe(true);
    expect(fixture.child.exitCode).toBe(null);
  }, 180_000);
});
