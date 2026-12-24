// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1025-int (this witness and the steer-queue.ts failed-start settle); the verification server = scripts/control-murage.ts owners; MAIN rules.
// MAIN-RULING q1025-int :14242, on a booted server (ASTRA :14276, P2): an owner line queued behind a busy bot is drained when the bot's turn
// ends (steer-queue.ts drainSteeredMessages, index.ts drainQueuedSends); its start fails for a reason of its own (the thread fill fails with a
// plain error, so ask-turn-device.ts runQueuedStart resolves "failed" and the line says it could not start). Its queue row ends "failed", like
// a rejected start's, never left "started" with its attempt open; the thread is not left blocked: the next line runs.
// Base 683526c663: the "failed" outcome settled nothing, so the row stayed "started".
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FILL_FAIL = "q1025-fill-fail", FILL_HOLD = "q1025-fill-hold", START_FAILED = "q1025-start-failed";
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
const statusOf = (sendId: string) => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", sendId)[0]?.status ?? "none";

posixOnly("MAIN-RULING :14242 on a booted server: a drained owner line whose start fails", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 47_000, span: 900 },
      // the thread fill (store.prepareThread, the drained start's prepare) fails once with a plain error while the control file names the
      // thread: a failure of the start's own, not a busy thread (classifyStartRefusal "fail")
      instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
    const {Store:QfStore}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const qfPrepare=QfStore.prototype.prepareThread;
    QfStore.prototype.prepareThread=function(threadId,...rest){const arm=path.join(process.env.MURAGE_DATA_DIR,${JSON.stringify(FILL_FAIL)});
      if(fs.existsSync(arm)&&fs.readFileSync(arm,'utf8')===threadId){fs.rmSync(arm,{force:true});return Promise.reject(new Error('fixture fill failed'));}
      const hold=path.join(process.env.MURAGE_DATA_DIR,${JSON.stringify(FILL_HOLD)});
      if(fs.existsSync(hold)&&fs.readFileSync(hold,'utf8')===threadId)return (async()=>{fs.writeFileSync(hold+'-taken',threadId);while(!qfClosing)await new Promise(resolve=>setTimeout(resolve,50));return qfPrepare.call(this,threadId,...rest);})();
      return qfPrepare.call(this,threadId,...rest);};
    // the drain's onFail line (index.ts drainQueuedSends), seen before the close's rewrite drops it: proof the start met its refusal and resolves "failed"
    const qfAppend=QfStore.prototype.appendMessage;
    QfStore.prototype.appendMessage=function(threadId,message,...rest){const name=message?.tool?.name;
      if(typeof name==='string'&&name.startsWith('error: queued message could not start'))fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,${JSON.stringify(START_FAILED)}),threadId+' '+name+'\\n');
      return qfAppend.call(this,threadId,message,...rest);};
    // the close's own signal releases a held fill (after the server's close handler has kept the row, in the same signal)
    let qfClosing=false;process.on('SIGTERM',()=>{qfClosing=true;});
  ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("its queue row ends failed (not started), its attempt closed, and the next line on the thread runs", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Faillead", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const leadText = "Faillead lead runs alone";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: leadText, noSteer: true })).status).toBe(202);
    await expect.poll(() => heldTurn(leadText), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn(leadText)!;
    const text = "fixture failed start words", sendId = "failstart-1025-send-01";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    writeFileSync(join(fixture.info.dataDir, FILL_FAIL), bot.threadId);
    process.kill(lead, "SIGKILL");
    // the drain took the row and its fill failed (the control file is consumed only there)
    await expect.poll(() => existsSync(join(fixture.info.dataDir, FILL_FAIL)), { timeout: 20000, interval: 100 }).toBe(false);
    // the behaviour: the row is settled failed with its line, its attempt is terminal (base: left started, attempt open)
    await expect.poll(() => statusOf(sendId), { timeout: 10000, interval: 100 }).toBe("failed");
    expect(readFileSync(join(fixture.info.dataDir, START_FAILED), "utf8"), "the line says it could not start").toContain(`${bot.threadId} error: queued message could not start: fixture fill failed`);
    expect(heldTurn(text)).toBeUndefined();
    expect(sql<{ phase: string }>("SELECT a.phase FROM send_attempts a JOIN owner_sends o ON o.thread_id=a.thread_id AND o.send_id=a.send_id WHERE o.send_id=?", sendId).map(row => row.phase)).toEqual(["terminal"]);
    expect(sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", bot.threadId).filter(row => row.text === text).length).toBe(1);
    // the thread is not blocked: the next line starts a turn
    const nextText = "fixture next line after the failed start";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: nextText, sendId: "failstart-1025-send-02", noSteer: true })).status).toBe(202);
    await expect.poll(() => heldTurn(nextText), { timeout: 20000, interval: 100 }).toEqual(expect.any(Number));
  }, 90000);

  // the shutdown path (index.ts beginAppClose): the close puts the drained owner row back to waiting (keepQueuedOwnerStarts) and its start,
  // released by the same signal, meets the close's own refusal (app_closing) and resolves "failed": only rows still started are failed, so
  // the kept row waits and runs on the next start (base: never failed either; the guard's mutant fails it and the line is lost)
  it("a drained owner line the close kept for the next start is not failed by the close's own refusal: it runs on the next start", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Closelead", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const leadText = "Closelead lead runs alone";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: leadText, noSteer: true })).status).toBe(202);
    await expect.poll(() => heldTurn(leadText), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn(leadText)!;
    const text = "fixture kept at close words", sendId = "failstart-1025-send-03";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, noSteer: true });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    writeFileSync(join(fixture.info.dataDir, FILL_HOLD), bot.threadId);
    process.kill(lead, "SIGKILL");
    // the drain took the row (started) and its fill is held
    await expect.poll(() => existsSync(join(fixture.info.dataDir, `${FILL_HOLD}-taken`)), { timeout: 20000, interval: 100 }).toBe(true);
    expect(statusOf(sendId)).toBe("started");
    rmSync(join(fixture.info.dataDir, FILL_HOLD), { force: true }); // the held fill waits for the close only; the next start's fill runs
    const firstLog = fixture.info.logPath;
    // the real close (SIGTERM) and a second start on the same data folder
    await fixture.restart();
    const closing = readFileSync(firstLog, "utf8");
    expect(closing, "the close kept the drained row for the next start").toContain(`thread ${bot.threadId} waits for the next start (kept at queue)`);
    expect(readFileSync(join(fixture.info.dataDir, START_FAILED), "utf8"), "the held start met the close's refusal before the process ended (it resolved failed)").toContain(`${bot.threadId} error: queued message could not start: Murage is closing`);
    // the behaviour: the kept line was not failed by the close's refusal; it runs on the next start
    await expect.poll(() => ({ status: statusOf(sendId), ran: heldTurn(text) !== undefined }), { timeout: 30000, interval: 200 }).toEqual({ status: "started", ran: true });
  }, 120000);
});
