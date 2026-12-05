// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue B2c (MAIN-RULING 2026-11-30T00:17:44Z; witness W-B2C), on a booted server: an owner message queued behind a busy bot
// is drained when the bot's turn ends; the drain commits its line (row "started") and starts the turn, which is admitted. A REAL write lock
// (testing/lock-after-commit.ts: BEGIN IMMEDIATE on a second connection) lands right after that commit, so the admitted turn's setup and
// then its own failure handling (card, settle) meet SQLITE_BUSY. Base: the thread was given back with the words in the chat, the row
// "started", no answer and no notice ("give-back step report failed: database is locked"). Fixed (index.ts startTurnAdmitting give-back):
// the turn is run once more from the same line, owed in lock-wait until the lock clears; a second lock failure owes the failure card.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

let fixture!: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
/** The engine's last turn (FAKE_CLAUDE_DUMP_EACH_TURN): its pid while it hangs, when its prompt holds `needle`. */
const heldTurn = (needle: string): number | undefined => {
  const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
  if (!existsSync(dumpFile)) return undefined;
  try {
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown };
    return JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  } catch { return undefined; }
};
const sql = <T,>(query: string, ...args: string[]): T[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
};

posixOnly("W-B2C a drained owner turn whose setup meets a lock after admission", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 46_000, span: 900 },
      instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60000);
  afterAll(async () => {
    if (process.env.LAC_DUMP && fixture) {
      process.stdout.write(JSON.stringify(sql("SELECT seq, status, dispatched, message_id, existing_message_id FROM owner_sends")) + "\n");
      process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /could not give|give-back|lock|busy|BUSY|refus|queued|drain|start|rror/.test(line)).slice(-80).join("\n") + "\n");
    }
    await fixture?.close();
  });

  it("a queued owner message whose admitted turn meets a 4500 ms lock runs once after the release, its words once, never a silent started row", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Drainlead", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "lead holds the bot" })).status).toBe(202);
    await expect.poll(() => heldTurn("lead holds the bot"), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn("lead holds the bot")!;
    const text = "fixture b2 drained start words", sendId = "busyqueue-b2start-send-01";
    // noSteer (the composer's "send after this turn"): the message waits in the queue instead of steering into the running turn
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    // the lock lands right after the drain's commit of the line + row "started" (send-store.ts settleWithLine), before the start runs
    armLockAfterCommit(fixture.info.dataDir, "UPDATE owner_sends SET status=.,message_id=. WHERE seq=", 4_500, "W-B2C");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL"); // the lead's turn ends, so the queue drains
    // the seam really fired at the drain (a GREEN can never come from a missed lock)
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-B2C");
    const statuses = new Set<string>();
    const outcome = () => {
      for (const row of sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", sendId)) statuses.add(row.status);
      const couldNotStart = sql<Record<string, unknown>>("SELECT * FROM messages WHERE thread_id=? AND role!='user'", bot.threadId).filter(row => /could not start/i.test(JSON.stringify(row))).length;
      return { ran: heldTurn(text) !== undefined, failed: statuses.has("failed") || statuses.has("refused"), couldNotStart };
    };
    await expect.poll(outcome, { timeout: 20000, interval: 200 }).toEqual({ ran: true, failed: false, couldNotStart: 0 });
    expect(lockAfterCommitLog(fixture.info.dataDir)).toContain("released W-B2C"); // it ran AFTER the release
    const lines = sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", bot.threadId).filter(row => row.text === text);
    expect(lines.length).toBe(1); // run from its one line, never a second copy
  }, 90000);

  it("when the one re-run meets a lock too, the chat shows the real reason: never a silent started row, never a third run", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Drainlead2", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "second lead holds the bot" })).status).toBe(202);
    await expect.poll(() => heldTurn("second lead holds the bot"), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn("second lead holds the bot")!;
    const text = "fixture b2 re-run meets a lock words", sendId = "busyqueue-b2rerun-send-01";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    armLockAfterCommit(fixture.info.dataDir, "UPDATE owner_sends SET status=.,message_id=. WHERE seq=", 3_000, "W-B2C-2a");
    await new Promise(resolve => setTimeout(resolve, 100));
    process.kill(lead, "SIGKILL");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-B2C-2a");
    // while the first lock holds nothing commits; the next attempt binding to commit is the re-run's own (its first setup write, the
    // one the first attempt never got past), and a second lock lands right after it, so the re-run's next writes meet a lock too
    armLockAfterCommit(fixture.info.dataDir, "INSERT INTO send_attempt_bindings VALUES", 3_000, "W-B2C-2b");
    const outcome = () => {
      const reason = sql<Record<string, unknown>>("SELECT * FROM messages WHERE thread_id=? AND role!='user'", bot.threadId).filter(row => /database is locked/i.test(JSON.stringify(row))).length;
      return { ran: heldTurn(text) !== undefined, reason: reason > 0 };
    };
    await expect.poll(outcome, { timeout: 30000, interval: 200 }).toEqual({ ran: false, reason: true });
    // the second lock really landed on the re-run (a GREEN never comes from a re-run that simply ran), and the reason came after it
    expect(lockAfterCommitLog(fixture.info.dataDir)).toEqual(expect.arrayContaining(["taken W-B2C-2b", "released W-B2C-2b"]));
    await new Promise(resolve => setTimeout(resolve, 3_000)); // no further re-run comes after the reason
    expect(outcome()).toEqual({ ran: false, reason: true });
    expect(sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", bot.threadId).filter(row => row.text === text).length).toBe(1);
  }, 120000);

  it("a lock that lands right after the first attempt binds (its seal meets the lock too) still gets the one re-run", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Drainlead3", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "third lead holds the bot" })).status).toBe(202);
    await expect.poll(() => heldTurn("third lead holds the bot"), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn("third lead holds the bot")!;
    const text = "fixture b2 lock after the first bind words", sendId = "busyqueue-b2bind-send-01";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    armLockAfterCommit(fixture.info.dataDir, "INSERT INTO send_attempt_bindings VALUES", 3_000, "W-B2C-3");
    await new Promise(resolve => setTimeout(resolve, 100));
    process.kill(lead, "SIGKILL");
    await expect.poll(() => heldTurn(text) !== undefined, { timeout: 30000, interval: 200 }).toBe(true);
    expect(lockAfterCommitLog(fixture.info.dataDir)).toEqual(expect.arrayContaining(["taken W-B2C-3", "released W-B2C-3"]));
    expect(sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", bot.threadId).filter(row => row.text === text).length).toBe(1);
  }, 90000);
});
