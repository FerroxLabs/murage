// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-cut1 (MAIN-RULING n4:17787 (1), FABLE n4:17756 H3 + n4:17873), on a booted server with a REAL write lock
// (testing/lock-after-commit.ts: BEGIN IMMEDIATE on a second connection right after the chosen commit).
// W-B2-idle: the lock lands right before the queue drain marks a waiting row dispatched (steer-queue.ts markDispatchedMany meets
//   SQLITE_BUSY past the busy wait). Pre-fix 3936f8209c: the drain returned false and nothing looked again, so the line sat queued on an
//   idle bot. Fixed: the 30 s room sweep drains queued sends, so it runs after the release with no further request.
// W-B2-line (self-review R1 of steer-queue.ts): three rows drain as one batch; the lock lands right after the first row's line commits and
//   outlasts both the second row's line write and its refusal. Pre-fix 05b2f91ed3: those rows stayed "dispatched" with no line and nothing
//   looked again. Fixed: the refusal that met the lock is made by the room sweep, so each is a refused chip.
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

const boot = async () => {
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
};
/** A bot on the hanging fixture engine whose first turn holds it; returns the bot and that turn's pid. */
const heldBot = async (name: string) => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const leadText = `${name} lead holds the bot`;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: leadText })).status).toBe(202);
  await expect.poll(() => heldTurn(leadText), { timeout: 20000 }).toEqual(expect.any(Number));
  return { bot, lead: heldTurn(leadText)! };
};
const statusesOf = (sendIds: string[]) => sendIds.map(id => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", id)[0]?.status ?? "none");

posixOnly("W-B2-idle / W-B2-line: a lock inside the queue drain of a bot whose turn just ended", () => {
  beforeAll(boot, 60000);
  afterAll(async () => {
    if (process.env.LAC_DUMP && fixture) {
      process.stdout.write(JSON.stringify(sql("SELECT seq, send_id, status, dispatched, message_id, isolated FROM owner_sends")) + "\n");
      process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|refus|queued|drain|rror/.test(line)).slice(-60).join("\n") + "\n");
    }
    await fixture?.close();
  });

  it("W-B2-idle a queued line whose drain cannot mark it (4500 ms lock) runs after the release with no further request", async () => {
    const { bot, lead } = await heldBot("Idlelead");
    const text = "fixture b2 idle drain words", sendId = "busyqueue-b2idle-send-01";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    // the turn's last cleanup commit runs right before the drain's markDispatchedMany (steer-queue.ts), so the mark meets the lock
    armLockAfterCommit(fixture.info.dataDir, "UPDATE send_attempts SET cleanup_owed=0 WHERE attempt_id IN", 4_500, "W-B2-idle");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-B2-idle");
    // nothing else happens on the thread: no request, no send; only the room sweep can start it
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("released W-B2-idle");
    // the look-again is the 30 s room sweep (MAIN-RULING n4:17787 (1); the lock's own look-again was deleted by :17674 (4)): within 40 s of the release
    await expect.poll(() => ({ ran: heldTurn(text) !== undefined, status: statusesOf([sendId])[0] }), { timeout: 40000, interval: 100 }).toEqual({ ran: true, status: "started" });
    expect(sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", bot.threadId).filter(row => row.text === text).length).toBe(1);
  }, 90000);

  it("W-B2-line three queued lines whose drain meets a lock (4500 ms, past the line write's and the refusal's busy waits) after the first line commits: the first runs or shows its failure, the other two end as refused chips, none left dispatched", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Linelead", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    // the lead runs alone (noSteer): plain sends cannot steer into it, so they wait as ordinary rows and drain as ONE batch
    const leadText = "Linelead lead runs alone";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: leadText, noSteer: true })).status).toBe(202);
    await expect.poll(() => heldTurn(leadText), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn(leadText)!;
    const ids = ["busyqueue-b2line-send-01", "busyqueue-b2line-send-02", "busyqueue-b2line-send-03"];
    const texts = ["fixture b2 line words one", "fixture b2 line words two", "fixture b2 line words three"];
    for (const [i, sendId] of ids.entries()) {
      const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: texts[i], sendId });
      expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    }
    expect(statusesOf(ids)).toEqual(["queued", "queued", "queued"]);
    // the drain commits the first row's line (send-store.ts settleWithLine) and the lock lands right after it: the second and third line
    // writes meet it, and so do their refusals (steer-queue.ts), each after its own 1 s busy wait
    armLockAfterCommit(fixture.info.dataDir, "UPDATE owner_sends SET status=.,message_id=. WHERE seq=", 4_500, "W-B2-line");
    await new Promise(resolve => setTimeout(resolve, 100));
    process.kill(lead, "SIGKILL");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-B2-line");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("released W-B2-line");
    // within 40 s of the release (the 30 s room sweep, MAIN-RULING n4:17787 (1)): the lock is the ordinary failure the owner sees
    // (n4:17674 (4)), a refused chip each, never a row left dispatched with no line (pre-fix: it held every later send of the thread)
    // and the engine is told only what committed
    // the first row's line committed; its turn start can meet the same lock, and then the owner sees the failure card after its line,
    // never a line that silently never runs (pre-fix 08d89231fe: the card write met the lock and was dropped)
    const firstOutcome = () => heldTurn(texts[0]!) !== undefined ? "ran" : sql<{ n: number }>("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND kind='activity' AND seq > (SELECT seq FROM messages WHERE thread_id=? AND role='user' AND text=?)", bot.threadId, bot.threadId, texts[0]!)[0]!.n > 0 ? "failure shown" : "silent";
    await expect.poll(() => ({ first: firstOutcome() === "silent" ? "silent" : "seen", waitingTold: [texts[1]!, texts[2]!].some(t => heldTurn(t) !== undefined), statuses: statusesOf(ids) }), { timeout: 40000, interval: 100 })
      .toEqual({ first: "seen", waitingTold: false, statuses: ["started", "refused", "refused"] });
    process.stdout.write(`[W-B2-line] first ${firstOutcome()}\n`);
  }, 120000);
});
