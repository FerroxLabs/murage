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
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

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
    // and it was the 30 s timeout path that wrote it (the handling did not win the lock in the owner line), not a late win after the release
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`room setup failure handling on thread ${room.threadId} did not win the write lock`);
  }, 120_000);
});
