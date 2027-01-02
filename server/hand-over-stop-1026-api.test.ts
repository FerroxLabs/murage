// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The engine has the message and works on it while another writer holds the write lock that Murage's record of it (the acceptance) needs. The
// answer may arrive whole meanwhile, a Stop may come, the server may die, or it may be the first message after a start. Real server, real routes,
// the real Claude driver on the fixture command, whose turns wait for a file; every engine process that got a turn is noted. All chats of one
// hold stand at the hand-over at the same time, so one long hold covers every moment of the wait.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const raw = async (method: string, path: string, body?: unknown) => {
  const began = performance.now();
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any, ms: Math.round(performance.now() - began) };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await raw(method, path, body);
  if (answer.status > 299) throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.body).slice(0, 300)}`);
  return answer.body;
};
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
/** Messages an engine read on its input that carry these words (a later turn of a room carries the earlier words as its history). */
const turns = (words: string) => lines(at("engine-input")).filter(line => JSON.parse(line).type === "user" && line.includes(words)).length;
const engines = () => [...new Set(lines(at("engine-pids")))].map(Number);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};

describe.skipIf(process.platform === "win32")("the engine works while its acceptance waits for a held write lock", () => {
  const report: unknown[] = [];
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: Array.from({ length: 200 }, () => "The engine's answer.") }, instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const at=name=>path.join(process.env.MURAGE_DATA_DIR,name);
      process.env.FAKE_CLAUDE_HOLD_MARKER='slowly';process.env.FAKE_CLAUDE_HOLD_GATE=at('engine-goes-on');process.env.FAKE_CLAUDE_HOLD_SEEN=at('engine-pids');process.env.FAKE_CLAUDE_INPUT_LOG=at('engine-input');
      // while the hold is armed, every turn stops as its engine hands it back, until the lock is held
      let parked=0;
      globalThis.waitHere=async()=>{
        if(!fs.existsSync(at('hold-arm')))return;
        fs.writeFileSync(at('hold-parked'),String(++parked));
        for(const end=Date.now()+60000;!fs.existsSync(at('hold-on'))&&Date.now()<end;)await new Promise(resolve=>setTimeout(resolve,5));
      };
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const loaded=next(url,context);
        if(!url.endsWith('/server/index.ts'))return loaded;
        let source=String(loaded.source);
        for(const anchor of ['{ ...directFence, providerRouteCurrent: routeCurrent })','{ ...roomFence, providerRouteCurrent: routeCurrent }, stopRoomTurn)']){
          if(source.split(anchor).length!==2)throw new Error('hand-over anchor missing: '+anchor);
          source=source.replace(anchor,()=>anchor+'.then(async value=>{await globalThis.waitHere?.();return value;})');
        }
        return {...loaded,source};
      }});
    ` });
    await signIn();
  }, 120_000);
  afterAll(async () => { if (process.env.HAND_OVER_REPORT) for (const row of report) process.stdout.write(`HAND ${JSON.stringify(row)}\n`); await fixture?.close(); });

  let made = 0;
  const chat = async (room: boolean) => {
    const name = `Chat ${++made}`, key = `chat${made}x`;
    const bot = (await api("POST", "/api/bots", { name })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    let threadId = bot.threadId, path = `/api/bots/${bot.id}`;
    if (room) {
      const group = (await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
      threadId = group.threadId; path = `/api/groups/${group.id}`;
    }
    const list = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
    const had = (await list()).length;
    return { bot, room, key, path, threadId,
      send: (text: string) => raw("POST", `${path}/messages`, { ...(room ? {} : { threadId }), text: `${key} ${text}` }),
      stop: () => raw("POST", `${path}/interrupt`, { threadId }),
      idle: async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy !== true,
      // without the progress row that a start of more than a few seconds shows (a busy machine)
      said: async () => (await list()).slice(had).filter(row => !String(row.tool?.name).startsWith("Loading ")).map(row => row.role === "user" ? `user:${String(row.text).replace(`${key} `, "")}` : row.kind === "text" ? `bot:${row.text}` : `${row.kind}:${row.tool?.ok}:${row.tool?.name}`) };
  };
  type Chat = Awaited<ReturnType<typeof chat>>;
  const ANSWER = "bot:The engine's answer.";
  /** Sends one slow message in every chat and holds the lock once every engine has handed its turn back; `during` counts from the hold. */
  const underLock = async (chats: Chat[], heldMs: number, during: (after: (ms: number) => Promise<void>) => Promise<void>, atTheEnd?: () => Promise<void>) => {
    for (const name of ["hold-on", "hold-parked", "engine-goes-on", "engine-pids"]) rmSync(at(name), { force: true });
    writeFileSync(at("hold-arm"), "1");
    const sent = chats.map(one => one.send("slowly"));
    const before = parkedSoFar;
    await expect.poll(() => existsSync(at("hold-parked")) ? Number(readFileSync(at("hold-parked"), "utf8")) - before : 0, { timeout: 60_000 }).toBe(chats.length);
    parkedSoFar = before + chats.length;
    await expect.poll(() => engines().length, { timeout: 20_000 }).toBe(chats.length);
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    try {
      holder.exec("BEGIN IMMEDIATE");
      rmSync(at("hold-arm"), { force: true });
      writeFileSync(at("hold-on"), "1");
      const began = performance.now(), after = (ms: number) => pause(Math.max(0, began + ms - performance.now()));
      const work = during(after);
      if (atTheEnd) { await work; await atTheEnd(); } else await after(heldMs);
      holder.exec("COMMIT");
      await work;
    } finally { holder.close(); }
    expect((await Promise.all(sent)).map(answer => answer.status)).toEqual(chats.map(() => 202));
  };
  let parkedSoFar = 0;
  const settled = async (chats: Chat[]) => { for (const one of chats) await expect.poll(one.idle, { timeout: 30_000 }).toBe(true); await pause(1_500); };

  it("Stop at the start, in the middle and in the last second of the wait: the engine closes at once, nothing is accepted, a later message runs", async () => {
    const plan = [false, true].flatMap(room => [200, 6_000, 11_200].map(moment => ({ room, moment })));
    const chats: Chat[] = []; for (const one of plan) chats.push(await chat(one.room));
    const stops: Array<Array<{ status: number; ms: number }>> = plan.map(() => []), later: Array<Promise<{ status: number }>> = [];
    let left: number[] = [];
    await underLock(chats, 12_500, async after => {
      await Promise.all(plan.map(async ({ moment }, i) => {
        const press = async () => { const { status, ms } = await chats[i]!.stop(); stops[i]!.push({ status, ms }); };
        await after(moment); await press();
        if (moment === 6_000) { await press(); later.push(chats[i]!.send("later")); }
      }));
      left = engines().filter(alive);
      writeFileSync(at("engine-goes-on"), "1");
    });
    expect((await Promise.all(later)).map(answer => answer.status)).toEqual([202, 202]);
    await expect.poll(async () => (await Promise.all(chats.map(one => one.said()))).flat().filter(row => row === ANSWER).length, { timeout: 40_000 }).toBe(2);
    await settled(chats);
    const seen = await Promise.all(chats.map(async (one, i) => ({ ...plan[i]!, stops: stops[i]!.map(stop => stop.status), turns: turns(one.key), said: await one.said() })));
    report.push({ left }, ...seen.map((row, i) => ({ ...row, ms: stops[i]!.map(stop => stop.ms) })));
    expect(left, "engine processes still alive before the lock was free").toEqual([]);
    expect(Math.max(...stops.flat().map(stop => stop.ms)), "the answer does not wait for the lock").toBeLessThan(5_000);
    expect(seen.map(({ said, ...row }) => ({ ...row, answers: said.filter(line => line === ANSWER).length, failures: said.filter(line => line.startsWith("activity:false")) })))
      .toEqual(plan.map(({ room, moment }) => moment === 6_000 ? { room, moment, stops: [200, 200], turns: 2, answers: 1, failures: [] } : { room, moment, stops: [200], turns: 1, answers: 0, failures: [] }));
  }, 180_000);

  it("everything of a bot stopped during the wait: its engine closes at once and nothing is accepted", async () => {
    const chats = [await chat(false), await chat(true)];
    let answers: Array<Promise<{ status: number }>> = [], left: number[] = [];
    await underLock(chats, 4_000, async after => {
      await after(500);
      answers = chats.map(one => raw("POST", `/api/bots/${one.bot.id}/interrupt`, { all: true }));
      await after(3_000);
      left = engines().filter(alive);
      writeFileSync(at("engine-goes-on"), "1");
    });
    const statuses = (await Promise.all(answers)).map(answer => answer.status);
    await settled(chats);
    const said = await Promise.all(chats.map(one => one.said()));
    report.push({ all: said, left });
    expect([statuses, left, said.map(list => list.filter(line => !line.includes("Loading"))), chats.map(one => turns(one.key))]).toEqual([[200, 200], [], [["user:slowly", "activity:true:Stopped by you"], ["user:slowly", "activity:true:Stopped by you"]], [1, 1]]);
  }, 120_000);

  it("delete pressed during the wait: refused while the turn runs, whose answer is kept; after a Stop the engine closes at once and the bot goes", async () => {
    const chats = [await chat(false), await chat(true), await chat(false), await chat(true)], deleted: number[] = [], stopped: number[] = [];
    const remove = (one: Chat) => raw("DELETE", one.room ? one.path : `/api/bots/${one.bot.id}`, {});
    let left = 0;
    const work: Array<Promise<unknown>> = [];
    await underLock(chats, 4_000, async after => {
      await after(500);
      for (const one of chats.slice(0, 2)) work.push(remove(one).then(answer => deleted.push(answer.status)));
      for (const one of chats.slice(2)) work.push(one.stop().then(answer => stopped.push(answer.status)));
      await after(3_000);
      left = engines().filter(alive).length;
      writeFileSync(at("engine-goes-on"), "1");
    });
    await Promise.all(work);
    await settled(chats);
    const said = await Promise.all(chats.map(one => one.said()));
    const gone = []; for (const one of chats.slice(2)) gone.push((await remove(one)).status);
    report.push({ deleted, stopped, left, gone, said });
    expect({ deleted, stopped, left, answers: said.map(list => list.filter(line => line === ANSWER).length), requests: chats.map(one => turns(one.key)), gone })
      .toEqual({ deleted: [409, 409], stopped: [200, 200], left: 2, answers: [1, 1, 0, 0], requests: [1, 1, 1, 1], gone: [200, 200] });
  }, 120_000);

  it("the whole answer arrives during the wait: stored once, in its place, and the message behind it starts after it", async () => {
    const chats = [await chat(false), await chat(true)], behind: Array<Promise<{ status: number }>> = [];
    let early: number[] = [];
    await underLock(chats, 5_000, async after => {
      await after(300);
      for (const one of chats) behind.push(one.send("behind"));
      await after(1_000);
      writeFileSync(at("engine-goes-on"), "1");
      await after(4_800);
      early = chats.map(one => turns(`${one.key} behind`));
    });
    expect((await Promise.all(behind)).map(answer => answer.status)).toEqual([202, 202]);
    await expect.poll(async () => (await Promise.all(chats.map(one => one.said()))).map(said => said.filter(row => row === ANSWER).length), { timeout: 40_000 }).toEqual([2, 2]);
    await settled(chats);
    const said = await Promise.all(chats.map(async one => (await one.said()).filter(line => !line.startsWith("activity:true"))));
    report.push({ early, whole: said });
    expect(early, "the message behind does not start before the acceptance is stored").toEqual([0, 0]);
    for (const one of said) { expect(one.filter(line => line === ANSWER)).toHaveLength(2); expect(one.filter(line => line.startsWith("activity"))).toEqual([]); expect(one[0]).toBe("user:slowly"); expect(one.at(-1)).toBe(ANSWER); }
    expect(chats.map(one => turns(one.key)), "one for each message").toEqual([2, 2]);
  }, 120_000);

  it("the server dies during the wait: the next start does not send the message again, says so, and the next message runs", async () => {
    const chats = [await chat(false), await chat(true)];
    await underLock(chats, 0, async after => { await after(1_500); }, async () => { process.kill(fixture.info.pid, "SIGKILL"); await pause(500); });
    writeFileSync(at("engine-goes-on"), "1");
    await fixture.restart();
    parkedSoFar = 0;
    await signIn();
    await pause(10_000);
    const said = await Promise.all(chats.map(one => one.said()));
    report.push({ afterRestart: said, turns: chats.map(one => turns(one.key)) });
    expect(chats.map(one => turns(one.key))).toEqual([1, 1]);
    expect(said).toEqual([["user:slowly", "activity:false:Murage closed while this was running, so there is no answer. Send it again when you want one."],
      ["user:slowly", "activity:false:stopped: Murage closed while this was running"]]);
    for (const one of chats) expect((await one.send("next")).status).toBe(202);
    await expect.poll(async () => (await Promise.all(chats.map(one => one.said()))).map(list => list.filter(line => line === ANSWER).length), { timeout: 40_000 }).toEqual([1, 1]);
  }, 120_000);

  it("right after a start a clean-up holds the database for three seconds as the first message is handed over: its answer is kept", async () => {
    const chats = [await chat(false), await chat(true)];
    for (const one of chats) {
      await fixture.restart();
      parkedSoFar = 0;
      await signIn();
      await underLock([one], 3_000, async after => { await after(500); writeFileSync(at("engine-goes-on"), "1"); });
      await expect.poll(async () => (await one.said()).filter(line => line === ANSWER || line.startsWith("activity:false")).length, { timeout: 20_000 }).toBeGreaterThan(0);
      await settled([one]);
      const said = await one.said();
      report.push({ firstAfterStart: said });
      expect([said.filter(line => line === ANSWER).length, said.filter(line => line.startsWith("activity:false")), turns(one.key)]).toEqual([1, [], 1]);
    }
  }, 180_000);

  for (const crash of ["before unlock", "after success", "with direct queue", "with fallback queue", "before step back"]) it(`Stop commits the queued cancellation before success: crash ${crash}`, async () => {
    const direct = crash === "with direct queue", fallback = crash === "with fallback queue";
    const file = at("config.json"), cfg = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...cfg, features: { ...cfg.features, roomsQueue: !fallback } }));
    await fixture.restart();
    parkedSoFar = 0;
    await signIn();
    const one = await chat(!direct);
    for (const name of ["hold-on", "hold-parked", "engine-goes-on", "engine-pids"]) rmSync(at(name), { force: true });
    writeFileSync(at("hold-arm"), "1");
    const sent = one.send("slowly");
    await expect.poll(() => existsSync(at("hold-parked")), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => engines().length, { timeout: 20_000 }).toBe(1);
    const queued = direct ? await raw("POST", `${one.path}/messages`, { threadId: one.threadId, text: `${one.key} queued second`, noSteer: true })
      : await one.send("queued second");
    expect(queued.body).toMatchObject({ queued: true, queueId: expect.any(String) });
    const holder = new DatabaseSync(at("messages.db"), { timeout: 10_000 });
    const query = direct || fallback ? "SELECT status AS state FROM owner_sends WHERE queue_id=?" : "SELECT state FROM room_requests WHERE id=?";
    const state = (db = holder) => db.prepare(query).get(queued.body.queueId)?.state;
    let atSuccess: unknown, early = false;
    try {
      expect(state()).toBe("queued");
      holder.exec("BEGIN IMMEDIATE");
      rmSync(at("hold-arm"));
      writeFileSync(at("hold-on"), "1");
      expect((await sent).status).toBe(202);
      await pause(500);
      const stop = (direct ? raw("POST", `${one.path}/interrupt`, { threadId: one.threadId, queueIds: [] }) : one.stop()).then(answer => {
        if (answer.body?.ok) atSuccess = state();
        return answer.status;
      }, () => null);
      await expect.poll(() => engines().filter(alive), { timeout: 5_000 }).toEqual([]);
      await pause(300);
      early = atSuccess !== undefined;
      if (crash === "after success") {
        holder.exec("COMMIT");
        expect(await stop).toBe(200);
      }
      const exited = new Promise(resolve => fixture.child.once("exit", resolve));
      fixture.child.kill("SIGKILL");
      await exited;
      await stop;
    } finally { holder.close(); }
    if (crash === "before step back") (await import("./installation-memory-downgrade.ts")).stepBackTo1026(fixture.info.dataDir);
    writeFileSync(at("engine-goes-on"), "1");
    await fixture.restart();
    parkedSoFar = 0;
    await signIn();
    await settled([one]);
    await pause(3_000);
    const db = new DatabaseSync(at("messages.db"), { readOnly: true });
    try {
      const after = state(db);
      expect({ early, atSuccess, after, starts: turns(`${one.key} queued second`) })
        .toEqual({ early: false, atSuccess: crash === "after success" ? "cancelled" : undefined, after: direct || fallback ? "refused" : "cancelled", starts: 0 });
    } finally { db.close(); }
    expect((await one.send("fresh")).status).toBe(202);
    await expect.poll(() => turns(`${one.key} fresh`), { timeout: 20_000 }).toBe(1);
    await settled([one]);
  }, 120_000);
});
