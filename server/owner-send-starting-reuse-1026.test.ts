// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H298 (q1026-phoneprovenance, MAIN-RULING r180 :44732): the close keeps an owner's send that is inside its start (keepStartingOwnerSends)
// only for the send that made the entry. owner_sends.seq is an INTEGER PRIMARY KEY without AUTOINCREMENT, so deleting the newest row (a bot
// delete) hands its number to the next send. An entry keyed by that number alone let the close (a) put an unrelated send back in line and
// answer the deleted send's request with the other send's queue id, and (b) lose a newer tracked send's entry when the older start settled.
// Real server process, real HTTP routes (POST /api/bots/:id/messages, DELETE /api/bots/:id), a real SIGTERM (the graceful close) and a real
// next start on the same data folder. The one fixture hook holds a named thread's start at the thread fill every start waits on (the send is
// marked dispatched, its turn not admitted), and calls the real method once let go. The reused seq is read from the real messages.db.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const INSTANCE = "sendreuse";
let fixture: VerificationServer, headers: Record<string, string>;
const raw = async (method: string, path: string, body?: unknown, proven = true) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(proven ? headers : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await raw(method, path, body);
  expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
  return response.body;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const file = (name: string) => join(fixture.info.dataDir, `${INSTANCE}-${name}`);
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const exited = (child: VerificationServer["child"]) => child.exitCode !== null || child.signalCode !== null;
type Bot = { id: string; threadId: string };

describe.skipIf(process.platform === "win32")("H298 the close keeps only the starting send that made the entry, never a send that reused its seq", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dir=process.env.MURAGE_DATA_DIR;
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
      cfg.computer={...cfg.computer,defaultForNewBots:'off'};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{FAKE_LATE_PLAIN_SESSION:'1'}};
      fs.writeFileSync(cfgFile,JSON.stringify(cfg));
      // a start of a thread whose hold file exists waits at the thread fill (only a turn start's own wait: startTurn), says so, and goes on
      // with the real method once the file is gone
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const prepareThread=Store.prototype.prepareThread;
      Store.prototype.prepareThread=async function(threadId,...rest){
        const hold=path.join(dir,'${INSTANCE}-hold-'+threadId);
        if(fs.existsSync(hold)&&String(new Error('at').stack).includes('startTurn')){
          fs.writeFileSync(path.join(dir,'${INSTANCE}-waiting-'+threadId),'');
          while(fs.existsSync(hold))await new Promise(resolve=>setTimeout(resolve,20));
        }
        return prepareThread.call(this,threadId,...rest);
      };
      // what the server itself answers each send request (a close may cut the connection before the client reads it), one JSON line each
      const answerHttp=await import('node:http');
      const answerEnd=answerHttp.ServerResponse.prototype.end;
      answerHttp.ServerResponse.prototype.end=function(chunk,...rest){
        const at=this.req?.method==='POST'?String(this.req.url).split('?')[0]:'';
        if(at.startsWith('/api/bots/')&&at.endsWith('/messages')&&at.split('/').length===5)fs.appendFileSync(path.join(dir,'${INSTANCE}-answers'),JSON.stringify({path:at,status:this.statusCode,body:typeof chunk==='string'||chunk instanceof Uint8Array?String(chunk):''})+String.fromCharCode(10));
        return answerEnd.call(this,chunk,...rest);
      };
    ${retryInstrumentation}` }).catch(error => { const at = /see (\S+\.log)/.exec(String(error))?.[1]; if (at) console.error(readFileSync(at, 'utf8').slice(-4000)); throw error; });
    await login();
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  const newBot = async (name: string): Promise<Bot> => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: INSTANCE, model: "late-1" } })).bot as Bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    return bot;
  };
  const rows = (threadId: string): Array<{ seq: number; queue_id: string; status: string }> => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000, readOnly: true });
    try { return db.prepare("SELECT seq, queue_id, status FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId) as any; } finally { db.close(); }
  };
  /** The send's start is held (its row dispatched, its turn not admitted); the request is still open. */
  const sendHeld = async (bot: Bot, text: string, proven = true) => {
    writeFileSync(file(`hold-${bot.threadId}`), "");
    void raw("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }, proven).catch(() => undefined);
    await expect.poll(() => existsSync(file(`waiting-${bot.threadId}`)), { timeout: 30_000 }).toBe(true);
    expect(rows(bot.threadId).map(row => row.status), "setup: the send is inside its start (dispatched)").toEqual(["dispatched"]);
  };
  /** Every answer the server wrote to this bot's send requests: status and queue id. */
  const answers = (bot: Bot) => (existsSync(file("answers")) ? readFileSync(file("answers"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter(row => row.path === `/api/bots/${bot.id}/messages`).map(row => { let body: any = {}; try { body = JSON.parse(row.body); } catch { /* not JSON */ } return { status: row.status as number, queued: body.queued === true, queueId: body.queueId as string | undefined }; });
  const release = (bot: Bot) => rmSync(file(`hold-${bot.threadId}`), { force: true });
  /** The send's row is deleted with its bot (the real route), while its start is still held. */
  const deleteBot = async (bot: Bot) => {
    const [row] = rows(bot.threadId);
    expect((await raw("DELETE", `/api/bots/${bot.id}`)).status, "setup: the bot delete succeeds while its send is starting").toBeLessThan(300);
    expect(rows(bot.threadId), "setup: the deleted bot's send row is gone").toEqual([]);
    return row;
  };
  /** A real SIGTERM; the close's own log, once the closing server exited; then the next server on the same folder. */
  const closeServer = async (afterSignal: () => void) => {
    const closing = fixture.child, closingLog = fixture.info.logPath;
    closing.kill("SIGTERM");
    await sleep(300);
    afterSignal();
    for (let waited = 0; waited < 30_000 && !exited(closing); waited += 50) await sleep(50);
    if (process.env.H298_DIAG) console.warn(readFileSync(closingLog, "utf8").split("\n").filter(l => /turn|send|close|shutdown|delet/i.test(l)).slice(-60).join("\n"));
    const log = existsSync(closingLog) ? readFileSync(closingLog, "utf8") : "";
    return { exited: exited(closing), keptAtSend: (threadId: string) => log.includes(`the owner's message on thread ${threadId} waits for the next start (kept at send)`) };
  };
  // each cell closes the server; the next cell starts on the next server (same data folder), whether or not the cell passed
  beforeEach(async () => { if (exited(fixture.child)) { await fixture.restart(); await login(); } }, 180_000);

  it("H298-a a send held in its start, its bot deleted, an unrelated send on the reused seq inside its start, then the close: the close neither puts that send back in line nor answers the deleted send with its queue id", async () => {
    const gone = await newBot("H298 deleted");
    const other = await newBot("H298 other");
    await sendHeld(gone, "the send whose bot is deleted");
    const deleted = await deleteBot(gone);
    // a send that is not kept at close (made without the app's proof) takes the number; it is inside its start as the close begins
    await sendHeld(other, "a line sent without the app's proof", false);
    const [reused] = rows(other.threadId);
    expect(reused?.seq, "setup: SQLite handed the deleted send's seq to this send").toBe(deleted.seq);
    expect(reused.queue_id, "setup: it is another send").not.toBe(deleted.queue_id);
    const closed = await closeServer(() => { release(gone); release(other); });
    expect(closed.exited, "setup: the server closed").toBe(true);
    // the behaviour (base 7c231517ef: the close read the reused row as the deleted send's, put it back to waiting and logged it kept on the
    // deleted thread): the unrelated send is not put back in line and no answer to the deleted send's request carries its queue id
    expect({ otherRequeued: rows(other.threadId)[0]?.status === "queued", keptOnDeletedThread: closed.keptAtSend(gone.threadId), goneAnsweredWithOther: answers(gone).some(answer => answer.queueId === reused.queue_id) },
      JSON.stringify({ gone: answers(gone), other: answers(other), rows: rows(other.threadId) }))
      .toEqual({ otherRequeued: false, keptOnDeletedThread: false, goneAnsweredWithOther: false });
  }, 240_000);

  it("H298-b a send held in its start, its bot deleted, a second tracked send on the reused seq inside its start, the first start settles, then the close: the newer send is kept and answered 202 queued with its own queue id", async () => {
    const gone = await newBot("H298b deleted");
    const other = await newBot("H298b other");
    await sendHeld(gone, "the send whose bot is deleted");
    const deleted = await deleteBot(gone);
    await sendHeld(other, "the owner's newer send");
    const [reused] = rows(other.threadId);
    expect(reused?.seq, "setup: SQLite handed the deleted send's seq to this send").toBe(deleted.seq);
    expect(reused.queue_id, "setup: it is another send").not.toBe(deleted.queue_id);
    // the deleted send's start goes on and settles (its bot is gone) before the close begins
    release(gone);
    await expect.poll(() => answers(gone).length, { timeout: 30_000, message: "setup: the deleted send's request is answered before the close" }).toBeGreaterThan(0);
    const closed = await closeServer(() => release(other));
    expect(closed.exited, "setup: the server closed").toBe(true);
    // the behaviour (base 7c231517ef: the first start's cleanup removed the newer send's entry, so the close did not keep it): the newer send is
    // kept at close, its row back to waiting, and its request answered 202 queued with its own queue id
    expect({ kept: closed.keptAtSend(other.threadId), status: rows(other.threadId)[0]?.status, answers: answers(other) }, JSON.stringify({ gone: answers(gone) }))
      .toEqual({ kept: true, status: "queued", answers: [{ status: 202, queued: true, queueId: reused.queue_id }] });
  }, 240_000);

  it("H298-control an untouched owner send inside its start when the close begins is kept and answered 202 queued with its own queue id", async () => {
    const bot = await newBot("H298 control");
    await sendHeld(bot, "the owner's send as the server closes");
    const [row] = rows(bot.threadId);
    const closed = await closeServer(() => release(bot));
    expect(closed.exited, "setup: the server closed").toBe(true);
    expect({ kept: closed.keptAtSend(bot.threadId), status: rows(bot.threadId)[0]?.status, answers: answers(bot) })
      .toEqual({ kept: true, status: "queued", answers: [{ status: 202, queued: true, queueId: row.queue_id }] });
  }, 240_000);
  it("H298 deferred settlements for distinct sends remain independent after a temporary database read failure", async () => {
    const gone = await newBot("H298 retry old");
    const other = await newBot("H298 retry new");
    await sendHeld(gone, "an old pending send");
    const deleted = await deleteBot(gone);
    await sendHeld(other, "a pending send with a failed start");
    const [reused] = rows(other.threadId);
    expect(reused.seq, "setup: reused row number").toBe(deleted.seq);
    expect(reused.queue_id).not.toBe(deleted.queue_id);
    writeFileSync(file("fail-start"), other.threadId);
    writeFileSync(file("settle-busy"), "");
    try {
      release(other);
      await expect.poll(() => answers(other).length, { timeout: 30_000 }).toBeGreaterThan(0);
      release(gone);
      await expect.poll(() => answers(gone).length, { timeout: 30_000 }).toBeGreaterThan(0);
      // Both request failures must have reached the real deferred-settlement path while its database read is unavailable.
      expect(answers(other)[0]?.status).toBeGreaterThanOrEqual(400);
      expect(answers(gone)[0]?.status).toBeGreaterThanOrEqual(400);
      expect(readFileSync(file("settle-attempts"), "utf8").split("\n").filter(line => line === "direct").length).toBe(2);
      expect(rows(other.threadId)[0]?.status).toBe("dispatched");
    } finally {
      rmSync(file("settle-busy"), { force: true });
    }
    await expect.poll(() => existsSync(file("settle-swept")), { timeout: 45_000, interval: 200, message: "setup: the real sweep ran after the read failure cleared" }).toBe(true);
    expect(rows(other.threadId)[0]?.status).toBe("refused");
  }, 120_000);
});

// Model an intermittent SQLite read failure without mocking the direct-send settle or room sweep.
const retryInstrumentation = `
  const heldPrepare=Store.prototype.prepareThread;
  Store.prototype.prepareThread=async function(threadId,...rest){
    const result=await heldPrepare.call(this,threadId,...rest);
    const fail=path.join(dir,'${INSTANCE}-fail-start');
    if(fs.existsSync(fail)&&fs.readFileSync(fail,'utf8')===threadId&&String(new Error().stack).includes('startTurn')){
      fs.rmSync(fail,{force:true});
      throw new Error('fixture thread preparation failed');
    }
    return result;
  };
  const {DatabaseSync}=await import('node:sqlite');
  const prepare=DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare=function(sql){
    const statement=prepare.call(this,sql);
    if(sql==='SELECT * FROM owner_sends WHERE seq=?'){
      const get=statement.get;
      statement.get=function(...args){
        const stack=String(new Error().stack);
        if(!stack.includes('settleFailedSend'))return get.apply(this,args);
        const sweep=stack.includes('requeueStrandedRoomRequests');
        if(fs.existsSync(path.join(dir,'${INSTANCE}-settle-busy'))){
          fs.appendFileSync(path.join(dir,'${INSTANCE}-settle-attempts'),(sweep?'sweep':'direct')+String.fromCharCode(10));
          throw Object.assign(new Error('database is locked'),{errcode:5});
        }
        const result=get.apply(this,args);
        if(sweep)setImmediate(()=>fs.writeFileSync(path.join(dir,'${INSTANCE}-settle-swept'),''));
        return result;
      };
    }
    return statement;
  };
`;
