// PEERS pick 4, pre-compaction memory flush (1.0.24 q1024-memflush). Through the real server and the real Claude driver: before an
// owner turn's engine compacts its chat (the fake CLI calls the PreCompact hook the host registered at initialize, then holds the
// turn), what the owner said earlier is saved as ordinary owner memory, even when capture is behind.
// The fixture is the real store's state (board: backlog 23,074 and growing): the memory worker never gets to the thread (its start is
// a no-op here) and the owner's earlier words are older than the turn's quarter-hour catch-up window (the server clock moves 20
// minutes between the turns). The turn's own catch-up then captures nothing (jobs.ts recentWithinMs: an older open job is "the
// worker's"), and the worker is held for the whole owner turn, so without the flush the earlier words stay uncaptured while the
// engine drops them. On top, capture is far behind (MEMFLUSH3): 300 newer owner lines wait in the same thread, written through the
// real capture path (capture.ts captureMessage, as the message store does), so the owner's earlier decision is the OLDEST open job,
// outside the newest-first catch-up window (jobs.ts CLAIM_WINDOW 256) and past any fixed job cap; 10 of them backed off (deferred an
// hour) and 10 sit under another holder's live lease that runs out a few seconds into the turn. 300 more wait in another bot's
// thread as noise (whether the owner's view reads that bot is not asserted). The engine is answered at once (nothing runs before the
// answer, MAIN-RULING local-memory-budget) and the reply is delivered.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { writeWhole } from "./testing/whole-file.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const HOLD = "__memflush_hold__";
const CANARY = "MEMFLUSH-CANARY we decided the launch moves to Friday";
const WORKER = join(dirname(fileURLToPath(import.meta.url)), "memory", "worker-controller.ts");
const DATABASE = join(dirname(fileURLToPath(import.meta.url)), "database.ts");
const CAPTURE = join(dirname(fileURLToPath(import.meta.url)), "memory", "capture.ts");
const BACKLOG = 300;
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const botState = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const file = (name: string) => join(fixture.info.dataDir, name);
/** Capture jobs of the sources made from one message, as stored. */
const captureOf = (threadId: string, messageId: string): Array<{ stage: string; status: string }> => {
  const db = new DatabaseSync(file("messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT j.stage AS stage, j.status AS status FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id WHERE s.thread_id=? AND s.message_id=? ORDER BY j.rowid")
      .all(threadId, messageId) as Array<{ stage: string; status: string }>;
  } finally { db.close(); }
};
const captured = (threadId: string, messageId: string) => captureOf(threadId, messageId).some(job => job.status === "complete");
/** Backlog lines of a thread whose capture completed, as stored. */
const backlogCaptured = (threadId: string): number => {
  const db = new DatabaseSync(file("messages.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT count(DISTINCT s.message_id) AS n FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id WHERE s.thread_id=? AND s.message_id LIKE 'backlog-same-%' AND j.stage='capture' AND j.status='complete'").get(threadId)!.n);
  } finally { db.close(); }
};
/** Open capture jobs of a thread, as stored. */
const openCaptures = (threadId: string): number => {
  const db = new DatabaseSync(file("messages.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id WHERE s.thread_id=? AND j.stage='capture' AND j.status IN ('pending','partial','deferred','leased')").get(threadId)!.n);
  } finally { db.close(); }
};
const seeded = () => existsSync(file("flush-seed.done")) ? readFileSync(file("flush-seed.done"), "utf8").trim().split("\n").filter(Boolean) : [];
const seed = async (threadId: string, tag: string) => {
  writeWhole(file("flush-seed"), JSON.stringify({ threadId, n: BACKLOG, tag }));
  await expect.poll(seeded, { timeout: 20000 }).toContain(tag);
};
/** The host's answers to the fake CLI's PreCompact hook callbacks, in order. */
const hookAnswers = (): Array<{ subtype: string; response?: unknown }> => existsSync(file("flush-hook.log"))
  ? readFileSync(file("flush-hook.log"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line).response).filter((r: any) => r?.request_id === "hook-precompact-1")
  : [];
const holds = () => existsSync(file("flush-held")) ? readFileSync(file("flush-held"), "utf8").trim().split("\n").filter(Boolean).length : 0;
let botId = "";
/** Reads until done or the timeout, then returns the last value (soft assertions after it, so a run without the flush still reaches each). */
const settle = async <T>(read: () => T, done: (value: T) => boolean, timeout: number, interval: number): Promise<T> => {
  const end = Date.now() + timeout; let value = read();
  while (!done(value) && Date.now() < end) { await new Promise(resolve => setTimeout(resolve, interval)); value = read(); }
  return value;
};

posixOnly("pre-compaction memory flush (Claude PreCompact hook)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const { pathToFileURL } = await import('node:url');
      // Capture is behind: the background worker never starts (a turn still runs its own catch-up step).
      const { MemoryWorkerController } = await import(pathToFileURL(${JSON.stringify(WORKER)}).href);
      MemoryWorkerController.prototype.start = function () {};
      // Backlog: owner lines written into a thread through the store's own capture call (flush-seed holds {threadId,n,tag}).
      const { database } = await import(pathToFileURL(${JSON.stringify(DATABASE)}).href);
      const { captureMessage } = await import(pathToFileURL(${JSON.stringify(CAPTURE)}).href);
      // Order, in this one process: when the hook answer leaves for the engine, and when the flush first reads the thread's open jobs.
      const orderFile = path.join(process.env.MURAGE_DATA_DIR, 'flush-order'), NL = String.fromCharCode(10);
      // (Duplex holds its own copy of Writable's write, and the engine's stdin is a Duplex socket.)
      const { Writable, Duplex } = await import('node:stream'); const net = await import('node:net'); const { DatabaseSync } = await import('node:sqlite');
      for (const proto of [Writable.prototype, Duplex.prototype, ...(Object.prototype.hasOwnProperty.call(net.Socket.prototype, 'write') ? [net.Socket.prototype] : [])]) {
        const write = proto.write; proto.write = function (chunk, ...rest) { try { if (String(chunk).includes('"request_id":"hook-precompact-1"')) fs.appendFileSync(orderFile, 'answer' + NL); } catch {} return write.call(this, chunk, ...rest); };
      }
      const prepare = DatabaseSync.prototype.prepare;
      // 'gate': the first statement anything reached through precompact-flush.ts prepares that is not the drain (the owner gate's
      // memory-mode read, index.ts setPreCompactFlush), on whichever tick it runs; 'flush': each drain read of the thread's open jobs.
      let gateSeen = false;
      DatabaseSync.prototype.prepare = function (sql, ...rest) {
        if (String(sql).includes("j.attempts<3 AND j.rowid>?")) fs.appendFileSync(orderFile, 'flush' + NL);
        else if (!gateSeen) { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 64; const stack = String(new Error().stack); Error.stackTraceLimit = limit;
          if (stack.includes('precompact-flush')) { gateSeen = true; fs.appendFileSync(orderFile, 'gate' + NL); } }
        return prepare.call(this, sql, ...rest);
      };
      const seedFile = path.join(process.env.MURAGE_DATA_DIR, 'flush-seed');
      setInterval(() => { if (!fs.existsSync(seedFile)) return; const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8')); fs.rmSync(seedFile);
        for (let i = 0; i < seed.n; i++) captureMessage(database(), seed.threadId, { id: seed.tag + '-' + i, at: Date.now(), role: 'user', kind: 'text', origin: 'desktop', text: 'backlog line ' + i + ' about the garden shed' });
        fs.appendFileSync(seedFile + '.done', seed.tag + String.fromCharCode(10)); }, 50).unref();
      // The server clock moves forward by the minutes written in clock-skew (read every 50 ms).
      const realNow = Date.now.bind(Date), skewFile = path.join(process.env.MURAGE_DATA_DIR, 'clock-skew');
      let skew = 0; setInterval(() => { try { skew = Number(fs.readFileSync(skewFile, 'utf8')) * 60_000 || 0; } catch {} }, 50).unref();
      Date.now = () => realNow() + skew;
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.flush={driver:'claudeAgent',displayName:'Flush fixture',config:{cli:${JSON.stringify(FAKE_CLAUDE)}},
        environment:{FAKE_CLAUDE_PRECOMPACT:'1',FAKE_CLAUDE_PRECOMPACT_MARKER:${JSON.stringify(HOLD)},FAKE_CLAUDE_HOLD_MARKER:${JSON.stringify(HOLD)},
          FAKE_CLAUDE_HOLD_GATE:path.join(process.env.MURAGE_DATA_DIR,'flush-gate'),FAKE_CLAUDE_HOLD_SEEN:path.join(process.env.MURAGE_DATA_DIR,'flush-held'),
          FAKE_CLAUDE_ELICIT_LOG:path.join(process.env.MURAGE_DATA_DIR,'flush-hook.log'),
          FAKE_CLAUDE_PRECOMPACT_DB:path.join(process.env.MURAGE_DATA_DIR,'messages.db'),FAKE_CLAUDE_PRECOMPACT_PROBE:'MEMFLUSH-CANARY',FAKE_CLAUDE_PRECOMPACT_SEEN:path.join(process.env.MURAGE_DATA_DIR,'flush-seen')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("W-FLUSH1: an owner turn that compacts saves the owner's words before it goes on, and still answers", async () => {
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "flush").models.options;
    const created = await api("POST", "/api/bots", { name: "Flush fixture", modelSelection: { instanceId: "flush", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    botId = bot.id;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);

    // Turn 1, a normal one: the owner states a decision. Nothing captures it (no worker; the turn's catch-up leaves its own prompt out).
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: CANARY })).status).toBe(202);
    await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
    const owner = (await messages(bot.threadId)).find(message => message.role === "user" && String(message.text).includes("MEMFLUSH-CANARY"));
    expect(owner, "owner message stored").toBeTruthy();
    expect(captured(bot.threadId, owner.id), JSON.stringify(captureOf(bot.threadId, owner.id))).toBe(false);
    // Capture far behind (MEMFLUSH3): 300 newer owner lines in this thread and 300 in another bot's thread, none captured.
    const other = await api("POST", "/api/bots", { name: "Flush backlog", modelSelection: { instanceId: "flush", model: models[0].id } });
    expect(other.status).toBe(201);
    await seed(bot.threadId, "backlog-same");
    await seed(other.body.bot.threadId, "backlog-other");
    expect(openCaptures(bot.threadId)).toBeGreaterThan(BACKLOG);
    expect(openCaptures(other.body.bot.threadId)).toBeGreaterThanOrEqual(BACKLOG);
    // 10 backlog jobs backed off for an hour, 10 under another holder's lease that ends 8 s after the server clock moves on.
    const now = Date.now(), db = new DatabaseSync(file("messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const jobsOf = (ids: string[]) => `SELECT j.id FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.stage='capture' AND s.thread_id=? AND s.message_id IN (${ids.map(() => "?").join(",")})`;
      const tens = (from: number) => Array.from({ length: 10 }, (_, i) => `backlog-same-${from + i}`);
      expect(db.prepare(`UPDATE memory_jobs SET status='deferred',retry_at=? WHERE id IN (${jobsOf(tens(10))})`).run(now + 5 * 3_600_000, bot.threadId, ...tens(10)).changes).toBe(10);
      expect(db.prepare(`UPDATE memory_jobs SET status='leased',lease_owner='other-holder',lease_until=? WHERE id IN (${jobsOf(tens(20))})`).run(now + 20 * 60_000 + 8000, bot.threadId, ...tens(20)).changes).toBe(10);
    } finally { db.close(); }
    // 20 minutes later, a long turn: its engine compacts first and then holds the turn.
    writeFileSync(file("clock-skew"), "20");
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Go on with the plan\n${HOLD}` })).status).toBe(202);
    await expect.poll(holds, { timeout: 20000 }).toBe(1);
    expect((await botState(bot.id)).busy).toBe(true);
    // FLUSH1 assertion: the owner's earlier decision, the oldest open job, is saved as owner memory while the compacting turn runs.
    expect.soft(await settle(() => captured(bot.threadId, owner.id), done => done, 8000, 100), "owner canary captured").toBe(true);
    // FLUSH3 assertion: the whole thread backlog is saved too, with no job cap: the backed-off jobs are taken over and the leased ones
    // are taken once their lease runs out.
    expect.soft(await settle(() => backlogCaptured(bot.threadId), n => n === BACKLOG, 25000, 200), "thread backlog captured").toBe(BACKLOG);
    // FLUSH4 assertion: nothing of the flush ran before the engine had its answer (MAIN-RULING local-memory-budget): not the owner gate
    // and its memory reads (GATESYNC), not the drain (PREANSWER).
    const order = existsSync(file("flush-order")) ? readFileSync(file("flush-order"), "utf8").trim().split("\n") : [];
    expect.soft(order.slice(0, 3), order.slice(0, 6).join(",")).toEqual(["answer", "gate", "flush"]);
    // The engine asked before compacting and was answered at once with "go on".
    expect(hookAnswers()).toEqual([{ subtype: "success", request_id: "hook-precompact-1", response: {} }]);

    // Never delays or stops the turn: released, it completes with its reply and no stop row.
    writeFileSync(file("flush-gate"), "go");
    await expect.poll(async () => (await botState(bot.id)).busy, { timeout: 20000 }).toBe(false);
    const rows = (await messages(bot.threadId)).filter(message => message.role === "bot" && message.turnId);
    expect(rows.some(message => message.kind === "text" && message.turnTerminal), JSON.stringify(rows)).toBe(true);
    expect(rows.some(message => message.kind === "activity" && message.tool?.ok === false), JSON.stringify(rows)).toBe(false);
  }, 90000);

  it("W-FLUSH2: a room turn that compacts saves nothing extra (owner-only; rooms strict)", async () => {
    expect(botId).not.toBe("");
    // Whatever W-FLUSH1 left held is let go first.
    writeFileSync(file("flush-gate"), "go");
    await expect.poll(async () => (await botState(botId)).busy, { timeout: 20000 }).toBe(false);
    rmSync(file("flush-gate"), { force: true });
    const created = await api("POST", "/api/bots", { name: "Room flush fixture", modelSelection: (await botState(botId)).modelSelection });
    expect(created.status).toBe(201);
    const roomBotId = created.body.bot.id as string;
    expect((await api("PATCH", `/api/bots/${roomBotId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const group = (await api("POST", "/api/groups", { name: "Flush room", memberIds: [roomBotId], setup: { bulletin: "", defaultResponder: { kind: "member", botId: roomBotId } } })).body.group;
    const room = group.threadId as string;
    expect((await api("POST", `/api/groups/${group.id}/messages`, { threadId: room, text: "ROOM-CANARY the room agreed on blue" })).status).toBeLessThan(300);
    await expect.poll(async () => (await messages(room)).some(message => message.role === "bot" && message.kind === "text" && message.turnTerminal), { timeout: 20000 }).toBe(true);
    await expect.poll(async () => (await botState(roomBotId)).busy, { timeout: 20000 }).toBe(false);
    const said = (await messages(room)).find(message => message.role === "user" && String(message.text).includes("ROOM-CANARY"));
    expect(said, "room message stored").toBeTruthy();
    expect(captured(room, said.id)).toBe(false);
    expect(captureOf(room, said.id)).toContainEqual({ stage: "capture", status: "pending" });
    writeFileSync(file("clock-skew"), "40");
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await api("POST", `/api/groups/${group.id}/messages`, { threadId: room, text: `Carry on\n${HOLD}` })).status).toBeLessThan(300);
    // Positive control: this turn's engine compacted too, and its hook was answered.
    await expect.poll(holds, { timeout: 20000 }).toBe(2);
    expect.soft(hookAnswers(), "room hook answered").toHaveLength(2);
    // FLUSH2 assertion: nothing from the room was saved by the compaction.
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(captured(room, said.id), JSON.stringify(captureOf(room, said.id))).toBe(false);
    writeFileSync(file("flush-gate"), "go");
    await expect.poll(async () => (await botState(roomBotId)).busy, { timeout: 20000 }).toBe(false);
  }, 60000);
});
