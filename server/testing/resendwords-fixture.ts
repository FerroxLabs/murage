// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 resendwords: a booted server whose added engine writes down everything it is handed (system, memory and message part), and the
// owner's own requests in a room: a waiting message, Stop, a restart, and Send again as the page sends it (Composer.tsx, send-delivery.ts).
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { restoreInstallation } from "../installation-restore.ts";
import { removeTempDirSync, waitForExit } from "./cleanup.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export type ResendRoom = { id: string; threadId: string; bots: string[] };
export type Chip = { room: ResendRoom; sendId: string; words: string };

const ENGINE = `
  const fs=await import('node:fs'),path=await import('node:path'),url=await import('node:url');
  const root=process.env.MURAGE_DATA_DIR,flag=name=>path.join(root,name),mod=file=>import(url.pathToFileURL(path.join(process.cwd(),file)).href);
  const {BUILT_IN_DRIVERS}=await mod('server/drivers/builtIn.ts'),{makeLateTerminalDriver}=await mod('server/testing/fake-late-terminal-driver.ts');
  const wait=async file=>{while(!fs.existsSync(file))await new Promise(resolve=>setTimeout(resolve,20));};
  const driver=makeLateTerminalDriver(),create=driver.create.bind(driver);
  driver.create=async input=>{
    const instance=await create(input),send=instance.adapter.sendTurn.bind(instance.adapter),reset=instance.adapter.resetSession?.bind(instance.adapter);
    const listeners=new Set(),onEvent=instance.adapter.onEvent.bind(instance.adapter);
    instance.adapter.onEvent=listener=>{listeners.add(listener);const off=onEvent(listener);return()=>{listeners.delete(listener);off();};};
    // a session this engine holds and never reported is ended in a room member's setup, before the engine is called (index.ts prepareRoomMemory):
    // the one point a test can hold a setup at
    const holding=threadId=>fs.existsSync(flag('hold-setup-'+threadId))&&!fs.existsSync(flag('go-setup-'+threadId)),has=instance.adapter.hasSession.bind(instance.adapter);
    instance.adapter.hasSession=threadId=>holding(threadId)||has(threadId);
    instance.adapter.resetSession=async threadId=>{
      if(holding(threadId)){fs.writeFileSync(flag('in-setup-'+threadId),'');await wait(flag('go-setup-'+threadId));}
      await reset?.(threadId);
    };
    instance.adapter.sendTurn=async turn=>{
      const all=[turn.system??'',JSON.stringify(turn.memoryContext??null),turn.text??''].join('\\n=====\\n');
      fs.appendFileSync(flag('resend-prompts'),JSON.stringify({threadId:turn.threadId,all})+'\\n');
      if(fs.existsSync(flag('hold-engine-'+turn.threadId))&&!fs.existsSync(flag('go-engine-'+turn.threadId))){fs.writeFileSync(flag('in-engine-'+turn.threadId),'');await wait(flag('go-engine-'+turn.threadId));}
      for(const token of new Set(all.match(/HOLDTOK\\d+Z/g)??[])){if(fs.existsSync(flag('release-'+token)))continue;fs.writeFileSync(flag('held-'+token),'');await wait(flag('release-'+token));}
      // an engine that has the prompt written and hands its turn id back only later (Pi). "written-named": it named its turn before the write
      const written=['written','written-named'].find(kind=>fs.existsSync(flag('hold-'+kind+'-'+turn.threadId))&&!fs.existsSync(flag('go-'+kind+'-'+turn.threadId)));
      if(written){
        const turnId='written-'+crypto.randomUUID();
        if(written==='written-named')for(const listener of [...listeners])listener({eventId:crypto.randomUUID(),type:'turn.started',provider:'fakeLateTerminal',providerInstanceId:instance.instanceId,createdAt:new Date().toISOString(),threadId:turn.threadId,turnId,...(turn.sourceContext?{sourceContext:turn.sourceContext}:{})});
        const attempt=turn.beforeSubmit?.();turn.attemptWritten?.(attempt);turn.onEngineWrite?.();
        fs.writeFileSync(flag('in-'+written+'-'+turn.threadId),'');await wait(flag('go-'+written+'-'+turn.threadId));
        return {turnId};
      }
      return send(turn);
    };
    const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);
    instance.adapter.interruptTurn=async(threadId,turnId)=>String(turnId).startsWith('written-')?{closeConfirmed:true}:interrupt(threadId,turnId);
    return instance;
  };
  BUILT_IN_DRIVERS.push(driver);
  const file=flag('config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
  config.instances.fixture={driver:'fakeLateTerminal',environment:{}};fs.writeFileSync(file,JSON.stringify(config));
`;

export async function resendServer(memory: "active" | "paused" | "never", serverRoot?: string) {
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000, instrumentationSource: ENGINE, serverRoot });
  let headers: Record<string, string> = {}, tokens = 0;
  const flag = (name: string) => join(fixture.info.dataDir, name);
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
  };
  const must = async (status: number, method: string, path: string, body?: unknown) => {
    const answer = await api(method, path, body);
    if (answer.status !== status) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
    return answer.body;
  };
  const until = async (what: string, done: () => unknown, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (done()) return;
    throw new Error(`timeout: ${what}`);
  };
  const read = <T,>(run: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(flag("messages.db"), { readOnly: true });
    try { db.exec("PRAGMA busy_timeout=5000"); return run(db); } finally { db.close(); }
  };
  const signIn = async () => { headers = {}; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await must(200, "GET", "/api/desktop-secret")).secret }; };
  const prompts = (room: ResendRoom): string[] => !existsSync(flag("resend-prompts")) ? [] : readFileSync(flag("resend-prompts"), "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { threadId: string; all: string }).filter(row => row.threadId === room.threadId).map(row => row.all);
  const row = (sendId: string) => read(db => db.prepare("SELECT * FROM owner_sends WHERE send_id=?").get(sendId)) as Record<string, any> | undefined;
  await signIn();
  if (memory !== "active") await must(200, "POST", "/api/memory/action", { action: "configure", mode: memory === "paused" ? "paused" : "off" });
  const olderQueue = (on: boolean) => must(200, "PATCH", "/api/config", { features: { roomsQueue: !on } });
  const token = () => `HOLDTOK${++tokens}Z`;
  const release = (tok: string) => writeFileSync(flag(`release-${tok}`), "");
  const held = (tok: string) => until(`${tok} held`, () => existsSync(flag(`held-${tok}`)));
  const post = async (room: ResendRoom, text: string, responderId?: string) => {
    const sendId = randomUUID();
    await must(202, "POST", `/api/groups/${room.id}/messages`, { text, threadId: room.threadId, sendId, mode: "chat", ...(responderId ? { responderId } : {}) });
    return sendId;
  };
  const kill = () => waitForExit(fixture.child, { signal: "SIGKILL" });
  const restart = async (root?: string) => { await fixture.restart(root); await signIn(); };
  const start = async () => { await restart(); await api("PATCH", "/api/instances/fixture", { enabled: true }); };
  /** The app's own backup of the closed data folder, restored over it. The test engine's own files are no part of a backup: put back after. */
  const restoreBackup = async () => {
    const parent = mkdtempSync(join(tmpdir(), "murage-resendwords-")), dir = fixture.info.dataDir;
    try {
      const saved = await writeInstallationArchive(dir, join(parent, "backup.zip")), kept = join(parent, "kept");
      cpSync(dir, kept, { recursive: true });
      await restoreInstallation(dir, saved.path, saved.sha256, {});
      activateInstallation(dir, reviewInstallation(dir).reviewHash);
      for (const name of readdirSync(kept)) if (/^(\.verification|resend-prompts|release-|held-|fake)/.test(name) && !existsSync(flag(name))) cpSync(join(kept, name), flag(name), { recursive: true });
    } finally { removeTempDirSync(parent); }
  };
  /** Holds the room's next member at `where` (its setup, handed its prompt and not answering yet, or written with no turn id handed back); `reached` waits for it, `go` lets it on. */
  const hold = (room: ResendRoom, where: "setup" | "engine" | "written" | "written-named") => {
    writeFileSync(flag(`hold-${where}-${room.threadId}`), "");
    return { reached: () => until(`held in ${where}`, () => existsSync(flag(`in-${where}-${room.threadId}`))), go: () => writeFileSync(flag(`go-${where}-${room.threadId}`), "") };
  };
  const stop = (room: ResendRoom) => api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
  /** The prompts after the first `from`, once there are `count` of them. */
  const next = async (room: ResendRoom, from: number, count: number) => {
    await until(`${count} prompts`, () => prompts(room).length >= from + count);
    return prompts(room).slice(from);
  };
  /** The round's own end: its request is closed and nothing more is written in the room. */
  const settled = async (room: ResendRoom) => {
    for (let last = -1, same = 0, end = Date.now() + 30_000; same < 6; await sleep(100)) {
      if (Date.now() > end) throw new Error("timeout: room settled");
      const now = read(db => Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id=?").get(room.threadId)!.n));
      same = now === last ? same + 1 : 0; last = now;
    }
  };
  return {
    prompts, olderQueue, token, release, held, hold, post, stop, next, settled, read, must,
    restart,
    close: () => fixture.close(),
    pauseMemory: () => must(200, "POST", "/api/memory/action", { action: "configure", mode: "paused" }),
    kill, start,
    engineOn: (enabled: boolean) => api("PATCH", "/api/instances/fixture", { enabled }),
    /** `first`: a bot already made, as the first member. "project": a project's own chat. */
    async room(responder: "everyone" | "member" | "mentions" | "project", first?: string): Promise<ResendRoom> {
      const name = `R${++tokens}`, bots: string[] = first ? [first] : [];
      for (const which of first ? ["Beta"] : ["Alpha", "Beta"]) {
        const { bot } = await must(201, "POST", "/api/bots", { name: `${which}${name}`, modelSelection: { instanceId: "fixture", model: "late-1" } });
        await must(200, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false }); bots.push(bot.id);
      }
      const { group } = responder === "project" ? await must(200, "POST", "/api/projects", { clientId: randomUUID(), purpose: name, mode: "chat", members: bots, leadBotId: bots[0] })
        : await must(201, "POST", "/api/groups", { name, memberIds: bots, setup: { bulletin: "", defaultResponder: responder !== "member" ? { kind: responder } : { kind: "member", botId: bots[0] } } });
      return { id: group.id, threadId: group.threadId, bots };
    },
    /** Each message waits behind work, `cause` happens to it, and the app is started again: a chip with Send again. */
    async chips(asked: Array<{ room: ResendRoom; words: string; responderId?: string }>, cause: "stopped" | "project ended" | "backup restored" = "stopped"): Promise<Chip[]> {
      if (cause === "stopped") await olderQueue(true);
      const made: Chip[] = [], working: string[] = [], rooms = [...new Set(asked.map(one => one.room))];
      for (const room of rooms) { const tok = token(); await post(room, `Earlier work ${tok}`, cause === "stopped" ? room.bots[0] : undefined); await held(tok); working.push(tok); }
      for (const one of asked) made.push({ room: one.room, words: one.words, sendId: await post(one.room, one.words, one.responderId) });
      if (cause === "stopped") for (const room of rooms) await stop(room);
      if (cause === "project ended") for (const room of rooms) await must(200, "PATCH", `/api/groups/${room.id}`, { channelProject: null });
      await kill(); for (const tok of working) release(tok);
      if (cause === "backup restored") await restoreBackup();
      await start();
      await until("chips", () => made.every(chip => row(chip.sendId)?.status === "refused"), 45_000);
      for (const room of rooms) await settled(room);
      if (cause === "stopped") await olderQueue(false);
      return made;
    },
    /** Send again, with the values of the chip on screen. */
    async again(chip: Chip): Promise<string> {
      const sent = row(chip.sendId)!, actionId = randomUUID();
      await must(202, "POST", `/api/groups/${chip.room.id}/messages`, { text: chip.words, threadId: chip.room.threadId, sendId: chip.sendId, mode: sent.mode ?? "chat", resend: true, actionId,
        ...(sent.responder_id ? { responderId: sent.responder_id } : {}), ...(sent.stop_gen ? { stopGen: sent.stop_gen } : {}), ...(sent.restore_gen && sent.restore_held ? { restoreGen: sent.restore_gen } : {}) });
      return `r-${actionId}`;
    },
  };
}
