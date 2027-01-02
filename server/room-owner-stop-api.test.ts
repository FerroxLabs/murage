import { PROVIDER_STOP_UNCONFIRMED_LINE } from "../shared/engine-close-copy.ts";
import { setSenderSubject } from "./sender-subject-store.ts";
import { stopEverywhereFromPhone } from "./testing/paired-phone-door.ts";
import { sendUnsignedRoomMessage, transcriptReaders } from "./testing/transcript-readers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { fixtureFileReceipt } from "./testing/fixture-file-receipt.ts";

const serverDir = dirname(fileURLToPath(import.meta.url));
const sendAction = /result = await retryWhileBusy\(\(\) => (sendStore\.resendAction\(scope, action, old => \{[\s\S]*?\n        \}\)), OWNER_BUSY_MS\);/;
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const observations = () => {
  const file = join(fixture.info.dataDir, "owner-stop.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
beforeEach(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const fs=await import('node:fs');const path=await import('node:path');
    const {registerHooks}=await import("node:module");
    const flag=name=>path.join(process.env.MURAGE_DATA_DIR,name);
    registerHooks({load(url,ctx,next){
      const loaded=next(url,ctx);
      if(!url.endsWith("/server/index.ts"))return loaded;
      const admission="const existing = replay();", bus="const commsBus: CommsBus = {";
      const retry="ownerSendPastSpeechRecovery(threadId, lineId, async () => retryWhileBusy(sendOnce, OWNER_SEND_QUEUE_MS)";
      const observed="ownerSendPastSpeechRecovery(threadId, lineId, async () => retryWhileBusy(async () => { try { return await sendOnce(); } catch (error) { if (isLockBusy(error)) { if (lineId === 'garden-next-page') globalThis.noteBusySend(); await globalThis.holdBusyResend(actionId); } throw error; } }, OWNER_SEND_QUEUE_MS)";
      const source=String(loaded.source).replace(admission,"await globalThis.waitForAdmission(); "+admission).replace(bus,"globalThis.parkApproved=({id,threadId})=>store.holdTaskContinuation(id,threadId,'Approved work',{id:'approved-work',dispatcher:'direct',principal:JSON.stringify(threadHumanPrincipal(threadId)),state:'authority',options:{workCause:'owner'}},false); "+bus).replace(retry,observed)
        .replace(${sendAction},"result = await retryWhileBusy(async () => { try { return $1; } catch (error) { if (isLockBusy(error)) await globalThis.holdBusyResend(action.actionId); throw error; } }, OWNER_BUSY_MS);");
      return {...loaded,source};
    }});
    const {syncBuiltinESMExports}=await import("node:module"), rename=fs.default.renameSync;
    fs.default.renameSync=(from,to)=>{
      if(String(to).endsWith("bots.json")&&fs.existsSync(flag("deny-roster"))&&fs.readFileSync(from,"utf8").includes(fs.readFileSync(flag("deny-roster"),"utf8")))throw Object.assign(new Error("write unavailable"),{code:"EIO"});
      return rename(from,to);
    };
    syncBuiltinESMExports();
    globalThis.noteBusySend=()=>fs.writeFileSync(flag("busy-send"),"");
    globalThis.holdBusyResend=async id=>{
      if(id!=="garden-early-press")return;
      fs.writeFileSync(flag("resend-busy"),"");
      while(!fs.existsSync(flag("resend-retry")))await new Promise(r=>setTimeout(r,20));
    };
    globalThis.waitForAdmission=async()=>{
      if(!fs.existsSync(flag("pause-admission")))return;
      fs.writeFileSync(flag("admission-wait"),"");
      while(!fs.existsSync(flag("allow-admission")))await new Promise(r=>setTimeout(r,20));
    };
    setInterval(()=>{
      if(!globalThis.parkApproved||!fs.existsSync(flag("park-card"))||fs.existsSync(flag("card-ready")))return;
      globalThis.parkApproved(JSON.parse(fs.readFileSync(flag("park-card"),"utf8")));
      fs.writeFileSync(flag("card-ready"),"");
    },20).unref();
    const {Server}=await import("node:http");
    const emit=Server.prototype.emit;
    Server.prototype.emit=function(event,...args){
      if(event==="request" && args[0].headers["x-test-writer"]){
        const at=name=>path.join(process.env.MURAGE_DATA_DIR,name);
        fs.writeFileSync(at("arrived"),"");
        const gate=new Int32Array(new SharedArrayBuffer(4));
        while(!fs.existsSync(at("locked"))) Atomics.wait(gate,0,0,5);
      }
      return emit.call(this,event,...args);
    };
    const {PiDriver}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers/pi.ts")).href)});
    const create=PiDriver.create;
    PiDriver.create=async function(input){
      const instance=await create.call(this,input);if(input.instanceId!=='ownerHold')return instance;
      instance.adapter.capabilities.runsOnOwnTools=true;const adapter=instance.adapter,stop=adapter.interruptTurn.bind(adapter),observe=adapter.awaitTurnTeardown.bind(adapter);
      const log=row=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'owner-stop.jsonl'),JSON.stringify(row)+'\\n');
      const send=adapter.sendTurn.bind(adapter);
      adapter.sendTurn=async input=>{const result=await send(input);log({send:true,threadId:input.threadId,turnId:result.turnId});
        while(fs.existsSync(flag('hold-handover')))await new Promise(r=>setTimeout(r,20));return result};
      adapter.interruptTurn=async(threadId,turnId)=>{log({stop:true,threadId,turnId});
        if(fs.existsSync(flag('hang-close')))await new Promise(()=>{});
        if(fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'close-'+threadId)) || fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'owner-retry')))return stop(threadId,turnId);
        return {closeConfirmed:false,reason:'timeout'}};
      let closing;
      adapter.awaitTurnTeardown=async(threadId,turnId)=>{
        log({observe:true,threadId,turnId});
        if(!fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'owner-close')))return {closeConfirmed:false,reason:'timeout'};
        closing??=stop(threadId,turnId);await closing;
        const receipt=await observe(threadId,turnId);log({closed:receipt.closeConfirmed,threadId,turnId});return receipt;
      };return instance;
    };
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.ownerHold={driver:'piAgent',displayName:'Owner stop fixture',config:{cli:${JSON.stringify(join(serverDir, "testing/fake-pi-cli.ts"))},fullAuto:true},environment:{FAKE_PI_MODE:'hold'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 80_000); // a server on a fresh home: measured median 10 s, p90 12 s, slowest 69 s of 30 starts on Linux, 38 s of 30 on Windows
afterEach(async () => { await fixture?.close(); });

async function heldRoom(source: "desktop" | "unsigned" | "goal" = "desktop", chat = false, others: string[] = []) {
  const made = await api("POST", "/api/bots", { name: "Stopped member", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const created = await api("POST", "/api/groups", { name: "Owner stop room", memberIds: [bot.id, ...others], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status).toBe(201);
  const group = created.body.group;
  const state = async () => (await api("GET", "/api/bots?messages=0")).body.groups.find((candidate: any) => candidate.id === group.id);
  writeFileSync(join(fixture.info.dataDir, "owner-stop.jsonl"), "");
  if (chat) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Read the garden plan", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => observations().some(row => row.send && row.threadId === bot.threadId), { timeout: 15000 }).toBe(true);
  }
  let runId: string | undefined;
  if (source === "unsigned") {
    await sendUnsignedRoomMessage(fixture.info.url, group.id, "Wait for an owner stop");
  } else if (source === "goal") {
    const made = await api("POST", "/api/routines", { name: "Room task", prompt: "Wait for an owner stop", target: "room-goal",
      groupId: group.id, botId: bot.id, runOn: "ember", schedule: { type: "once", at: Date.now() + 60_000 }, durationMinutes: 30 });
    expect(made.status).toBe(201);
    const started = await api("POST", `/api/routines/${made.body.routine.id}/run`);
    expect(started.status).toBe(201);
    runId = started.body.run.id;
  } else {
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "Wait for an owner stop" })).status).toBe(202);
  }
  await expect.poll(() => observations().filter(row => row.send).length, { timeout: 15000 }).toBe(chat ? 2 : 1);
  return { bot, group, state, runId };
}

it.each(["Stop everywhere", "Cancel room goal"])("%s keeps its warning with the signed owner", async command => {
  const { bot, runId } = await heldRoom(command === "Cancel room goal" ? "goal" : "unsigned");
  const child = observations().find(row => row.send);
  try {
    const answer = runId ? await api("POST", `/api/routine-runs/${runId}/cancel`) : await stopEverywhereFromPhone(fixture.info.url, bot.id);
    expect(answer.status).toBe(200);
    const { signed, unsigned } = await transcriptReaders(fixture.info.url, child.threadId);
    if (!runId) expect(unsigned.some(row => row.text === "Wait for an owner stop")).toBe(true);
    const warning = (row: typeof signed[number]) => row.tool?.name === PROVIDER_STOP_UNCONFIRMED_LINE;
    expect({ signed: signed.some(warning), unsigned: unsigned.some(warning) }).toEqual({ signed: true, unsigned: false });
  } finally {
    writeFileSync(join(fixture.info.dataDir, "owner-close"), "close allowed");
  }
});

it("Stop All logs an unconfirmed engine and settles a room operation after its exact child closes, while holding the next send", async () => {
  const { bot, group, state } = await heldRoom();
  const result = await api("POST", `/api/bots/${bot.id}/interrupt`, { all: true });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ stopped: 0, unconfirmed: 1 });
  expect((await state()).busyBotId).toBe(bot.id);
  const queued = await api("POST", `/api/groups/${group.id}/messages`, { text: "Wait for the first child to close" });
  expect(queued.status).toBe(202);
  expect(queued.body.queued).toBe(true);
  expect(observations().filter(row => row.send)).toHaveLength(1);
  expect((await api("DELETE", `/api/groups/${group.id}/queue/${queued.body.queueId}`)).status).toBe(200);
  writeFileSync(join(fixture.info.dataDir, "owner-close"), "close allowed");
  await expect.poll(async () => { const room = await state(); return !room.working && room.busyBotId === null; }, { timeout: 15000 }).toBe(true);
  const stops = observations().filter(row => row.stop), closed = observations().filter(row => row.closed);
  expect(stops).toHaveLength(1);
  expect(stops[0].turnId).toEqual(expect.any(String));
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({ threadId: group.threadId, turnId: stops[0].turnId });
  expect(observations().filter(row => row.send)).toHaveLength(1);
  const stopsLogged = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[stop] actor=desktop bot=${bot.id} thread=all`));
  expect(stopsLogged).toHaveLength(1);
  expect(stopsLogged[0]).toContain("result=unconfirmed");
});

it.each(["does not claim an unconfirmed close", "retries the retained speaker"])("paired Stop everywhere %s", async how => {
  const { bot, group, state } = await heldRoom();
  const press = () => stopEverywhereFromPhone(fixture.info.url, bot.id);
  try {
    const first = await press();
    const speaker = (await state()).busyBotId;
    const stops = () => observations().filter(row => row.stop).map(row => [row.threadId, row.turnId]);
    const child = observations().find(row => row.send);
    if (how === "does not claim an unconfirmed close") {
      const rows = (await api("GET", `/api/threads/${group.threadId}/messages?limit=200`)).body.messages;
      expect(rows.some((row: any) => row.text === "Wait for an owner stop")).toBe(true);
      expect({ first, speaker, stops: stops(), claimed: rows.some((row: any) => row.tool?.name === "Stopped by you") }).toEqual({
        first: { status: 200, body: { ok: true, stopped: 0, unconfirmed: 1 } }, speaker: bot.id, stops: [[group.threadId, child.turnId]], claimed: false,
      });
    } else {
      writeFileSync(join(fixture.info.dataDir, "owner-retry"), "");
      const second = await press();
      expect({ first, speaker, second, stops: stops(), remaining: (await state()).busyBotId }).toEqual({
        first: { status: 200, body: { ok: true, stopped: 0, unconfirmed: 1 } }, speaker: bot.id,
        second: { status: 200, body: { ok: true, stopped: 1, unconfirmed: 0 } },
        stops: [[group.threadId, child.turnId], [group.threadId, child.turnId]], remaining: null,
      });
    }
  } finally {
    writeFileSync(join(fixture.info.dataDir, "owner-close"), "close allowed");
  }
});

it.each([
  ["Stop everywhere", false], ["Cancel room goal", false],
  ["Stop everywhere", true], ["Cancel room goal", true],
] as const)("%s shows the ordinary Stop warning only when unconfirmed (confirmed %s)", async (command, confirmed) => {
  const { bot, runId } = await heldRoom(command === "Cancel room goal" ? "goal" : "desktop");
  const child = observations().find(row => row.send);
  try {
    if (confirmed) writeFileSync(join(fixture.info.dataDir, "owner-retry"), "");
    const answer = runId ? await api("POST", `/api/routine-runs/${runId}/cancel`) : await stopEverywhereFromPhone(fixture.info.url, bot.id);
    expect(answer.status).toBe(200);
    expect(observations().filter(row => row.stop)).toEqual([expect.objectContaining({ threadId: child.threadId, turnId: child.turnId })]);
    const rows = (await api("GET", `/api/threads/${child.threadId}/messages?limit=200`)).body.messages;
    expect(rows.filter((row: any) => row.tool?.name === PROVIDER_STOP_UNCONFIRMED_LINE && row.tool.ok === false)).toHaveLength(confirmed ? 0 : 1);
  } finally {
    writeFileSync(join(fixture.info.dataDir, "owner-close"), "close allowed");
  }
});

async function stopWithWriter(botId: string, db: DatabaseSync) {
  headers["x-test-writer"] = "1";
  const pending = api("POST", `/api/bots/${botId}/interrupt`, { all: true });
  delete headers["x-test-writer"];
  try {
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "arrived"))).toBe(true);
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  } finally { writeFileSync(join(fixture.info.dataDir, "locked"), ""); }
  return { pending };
}

it("reaches both conversations before the writer finishes", async () => {
  const { bot, group } = await heldRoom("desktop", true);
  const queued = await api("POST", `/api/groups/${group.id}/messages`, { text: "Read the next page", sendId: "next-garden-page" });
  expect(queued.body.queued).toBe(true);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const stops = () => observations().filter(row => row.stop).map(row => row.threadId).sort();
  const threads = [bot.threadId, group.threadId].sort();
  let early = false;
  const { pending } = await stopWithWriter(bot.id, db);
  void pending.then(answer => { early = !!answer.body?.stopped; });
  let before;
  try {
    await new Promise(resolve => setTimeout(resolve, 750));
    before = stops();
  } finally { db.close(); }
  const answer = await pending;
  expect({ before, early, counts: answer.body }).toMatchObject({ before: threads, early: false, counts: { stopped: 0, unconfirmed: 2 } });
  expect(stops()).toEqual(threads);
  const held = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[group.threadId];
  expect(held).toMatchObject([{ state: "refused", text: "Read the next page" }]);
}, 30000);

it("reports an incomplete stop when one conversation remains open", async () => {
  const { bot, group } = await heldRoom("desktop", true);
  writeFileSync(join(fixture.info.dataDir, "close-" + group.threadId), "");
  const answer = await api("POST", `/api/bots/${bot.id}/interrupt`, { all: true });
  expect(answer.body).toMatchObject({ stopped: 0, unconfirmed: 1 });
  expect(observations().filter(row => row.stop).map(row => row.threadId).sort()).toEqual([bot.threadId, group.threadId].sort());
}, 30000);

it.each(["send-actions", "messages"])("honours the last choice while %s waits", async route => {
  const { bot } = await heldRoom("desktop", true);
  const base = `/api/bots/${bot.id}`, threadId = bot.threadId;
  const sendId = "garden-waiting-note", text = "read the notes later";
  const first = await api("POST", base + "/messages", { text, threadId, sendId, noSteer: true });
  expect({ status: first.status, queued: first.body.queued }).toEqual({ status: 202, queued: true });
  writeFileSync(join(fixture.info.dataDir, "close-" + threadId), "");
  await api("POST", base + "/interrupt", { threadId, queueIds: [] });
  writeFileSync(join(fixture.info.dataDir, "owner-retry"), "");
  expect((await api("POST", base + "/interrupt", { all: true })).body.unconfirmed).toBe(0);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const old = db.prepare("SELECT * FROM send_attempts WHERE send_id=?").get(sendId)!;
  expect(old.stop_gen).toBeTruthy();
  const press = (actionId: string) => api("POST", base + "/" + route, route === "messages"
    ? { text, threadId, sendId, resend: true, actionId, stopGen: old.stop_gen }
    : { contract: 1, kind: "resend", actionId, threadId, sendId, attemptId: old.attempt_id, receiptRevision: old.revision,
      bindingEpoch: old.binding_epoch, replacementSendId: "r-" + actionId, stopGen: old.stop_gen, confirmDuplicate: false });
  const flag = (name: string) => join(fixture.info.dataDir, name);
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const pending = press("garden-early-press");
    try {
      await fixtureFileReceipt(flag("resend-busy"));
      db.exec("COMMIT");
      expect((await api("POST", base + "/interrupt", { all: true })).status).toBe(200);
    } finally { writeFileSync(flag("resend-retry"), ""); }
    const answer = await pending;
    const copies = db.prepare("SELECT send_id FROM owner_sends WHERE send_id=?").all("r-garden-early-press");
    expect({ status: answer.status, copies }, JSON.stringify(db.prepare("SELECT send_id, status, stopped FROM owner_sends WHERE thread_id=?").all(threadId))).toEqual({ status: 409, copies: [] });
    expect((await press("garden-later-press")).status).toBe(202);
    await expect.poll(() => observations().filter(row => row.send && row.threadId === threadId).length, { timeout: 15000 }).toBe(2);
  } finally { db.close(); }
}, 30000);

it("keeps the owner's choice through an interrupted save", async () => {
  const { bot, group } = await heldRoom();
  const text = "read the saved garden plan";
  const waiting = await api("POST", `/api/groups/${group.id}/messages`, { text, sendId: "garden-plan-restart" });
  expect(waiting.body.queued).toBe(true);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const stop = await stopWithWriter(bot.id, db);
  const pending = stop.pending.catch(() => undefined);
  try {
    await new Promise(resolve => setTimeout(resolve, 750));
    const gone = new Promise(resolve => fixture.child.once("exit", resolve));
    fixture.child.kill("SIGKILL");
    await gone;
  } finally { db.close(); }
  await pending;
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  const chips = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[group.threadId] ?? [];
  const lines = (await api("GET", `/api/threads/${group.threadId}/messages?limit=60`)).body.messages;
  expect({ chips, ran: lines.some((row: any) => row.text === text) }).toMatchObject({
    chips: [{ state: "refused", text, stopGen: expect.any(String) }], ran: false,
  });
}, 30000);

it.each(["script", "owner"])("respects the %s choice in a shared room", async caller => {
  const other = (await api("POST", "/api/bots", { name: "Second member", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } })).body.bot;
  expect((await api("PATCH", `/api/bots/${other.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const { bot, group, state } = await heldRoom("desktop", true, [other.id]);
  const text = "Read the garden calendar";
  const waiting = await api("POST", `/api/groups/${group.id}/messages`, { text, responderId: other.id, sendId: "garden-calendar-entry" });
  expect(waiting.body.queued).toBe(true);
  const local = await api("POST", `/api/bots/${bot.id}/messages`, { text: "Read the next chapter", threadId: bot.threadId, noSteer: true, sendId: "garden-chapter-entry" });
  expect(local.body.queued).toBe(true);
  const path = `/api/bots/${bot.id}/interrupt`;
  const grant = await api("POST", "/api/mcp-grants", { botId: bot.id, send: true });
  const result = caller === "owner" ? await api("POST", path, { all: true }) : await fetch(fixture.info.url + path, {
    method: "POST", headers: { "content-type": "application/json", "x-test-bare-loopback": "1", authorization: `Bearer ${grant.body.token}` },
    body: JSON.stringify({ all: true }),
  });
  expect(result.status).toBe(200);
  const pending = (await api("GET", "/api/bots?messages=0")).body.pendingSends;
  expect({ room: pending[group.threadId]?.[0]?.state, chat: pending[bot.threadId]?.[0]?.state,
    stopped: observations().filter(row => row.stop).map(row => row.threadId).sort() }).toEqual({
    room: caller === "owner" ? "refused" : "queued", chat: "refused", stopped: [bot.threadId, group.threadId].sort(),
  });
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  if (caller === "owner") expect((await api("GET", "/api/bots?messages=0")).body.pendingSends[group.threadId]).toMatchObject([{ state: "refused", text }]);
  await expect.poll(async () => (await state()).busyBotId, { timeout: 15000 }).toBe(caller === "owner" ? null : other.id);
  await expect.poll(() => observations().filter(row => row.send && row.threadId === group.threadId).length, { timeout: 15000 }).toBe(caller === "owner" ? 1 : 2);
}, 30000);

it("keeps a room message waiting if the owner stops during admission", async () => {
  const { group } = await heldRoom();
  const base = `/api/groups/${group.id}`, threadId = group.threadId, text = "Read the garden calendar";
  const flag = (name: string) => join(fixture.info.dataDir, name);
  writeFileSync(flag("pause-admission"), "");
  const pending = api("POST", base + "/messages", { text, threadId, sendId: "garden-next-question" });
  try {
    await expect.poll(() => existsSync(flag("admission-wait"))).toBe(true);
    const stop = await api("POST", base + "/interrupt", { threadId });
    expect(stop.status === 409 || stop.body.unconfirmed === true).toBe(true);
  } finally { writeFileSync(flag("allow-admission"), ""); }
  await pending;
  const chips = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? [];
  expect(chips).toContainEqual(expect.objectContaining({ text, state: "refused" }));
}, 30000);

it("keeps a waiting chat through an interrupted stop write", async () => {
  const made = await api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const { id, threadId } = made.body.bot, path = `/api/bots/${id}`;
  expect((await api("PATCH", path, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", path + "/messages", { text: "Read the garden plan", threadId })).status).toBe(202);
  await expect.poll(() => observations().filter(row => row.send && row.threadId === threadId).length, { timeout: 15000 }).toBe(1);

  const text = "Read the next page";
  expect((await api("POST", path + "/messages", { threadId, text, sendId: "garden-follow-up", noSteer: true })).body.queued).toBe(true);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000; CREATE TRIGGER missed_mark BEFORE UPDATE OF stopped ON owner_sends WHEN NEW.stopped=1 BEGIN SELECT RAISE(ABORT,'write unavailable'); END");
  writeFileSync(join(fixture.info.dataDir, "hang-close"), "");
  const pending = api("POST", path + "/interrupt", { threadId }).catch(() => undefined);
  try {
    await expect.poll(() => observations().some(row => row.stop && row.threadId === threadId), { timeout: 15000 }).toBe(true);
    const gone = new Promise(resolve => fixture.child.once("exit", resolve));
    fixture.child.kill("SIGKILL");
    await gone;
    db.exec("DROP TRIGGER missed_mark");
  } finally { db.close(); }
  await pending;
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  const chips = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? [];
  expect(chips).toContainEqual(expect.objectContaining({ text, state: "refused" }));
}, 30000);

it.each(["the room's Stop", "a Stop that names its turn", "a member talked over in a call"])("a question for another member after %s", async how => {
  const other = await secondMember(), { group, state } = await heldRoom("desktop", false, [other.id]);
  const text = "Read the second plan", threadId = group.threadId, overtalked = how === "a member talked over in a call";
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text, responderId: other.id, sendId: "second-room-question" })).body.queued).toBe(true);
  const named = how === "a Stop that names its turn" ? { turnStartedAt: (await state()).workingThreads[threadId].startedAt } : {};
  allowClose(threadId);
  expect(await api("POST", `/api/groups/${group.id}/interrupt`, { threadId, ...named, ...(overtalked ? { speakerOnly: true } : {}) })).toMatchObject({ status: 200, body: { ok: true } });
  const sends = () => observations().filter(row => row.send).length;
  if (overtalked) { await expect.poll(sends, { timeout: 15000 }).toBe(2); return; } // only that member was stopped: the other's question still runs
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect({ chips: await chipsOf(threadId), sends: sends() }).toEqual({ chips: [[text, "refused"]], sends: 1 });
}, 30000);

it("keeps approved work paused when the current answer stops", async () => {
  const made = await api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const { id, threadId } = made.body.bot, path = `/api/bots/${id}`;
  expect((await api("PATCH", path, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", path + "/messages", { text: "Read the garden plan", threadId })).status).toBe(202);
  await expect.poll(() => observations().filter(row => row.send && row.threadId === threadId).length, { timeout: 15000 }).toBe(1);

  const flag = (name: string) => join(fixture.info.dataDir, name);
  writeFileSync(flag("park-card"), JSON.stringify({ id, threadId }));
  await expect.poll(() => existsSync(flag("card-ready"))).toBe(true);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  writeFileSync(flag("close-" + threadId), "");
  expect((await api("POST", path + "/interrupt", { threadId })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(observations().filter(row => row.send && row.threadId === threadId)).toHaveLength(1);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  await expect.poll(() => observations().filter(row => row.send && row.threadId === threadId).length, { timeout: 8000 }).toBe(2);
}, 30000);

async function heldChat() {
  const made = await api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const { id, threadId } = made.body.bot, path = `/api/bots/${id}`, sendId = "garden-first-page";
  expect((await api("PATCH", path, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", path + "/messages", { text: "Read the garden plan", threadId, sendId })).status).toBe(202);
  const sends = () => observations().filter(row => row.send && row.threadId === threadId).length;
  await expect.poll(sends, { timeout: 15000 }).toBe(1);
  return { id, threadId, path, sendId, sends };
}
const chipsOf = async (threadId: string) => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []).map((row: any) => [row.text, row.state]);
const unproven = (answer: { status: number; body: any }) => answer.status === 409 || answer.body.unconfirmed === true;
const allowClose = (threadId: string) => writeFileSync(join(fixture.info.dataDir, "close-" + threadId), "");
async function killAndRestart(before = () => {}) {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  fixture.child.kill("SIGKILL");
  await gone;
  before();
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
}

it.each(["thread", "named turn"])("keeps a chat message waiting after an unproven %s stop, and the next one after a second stop", async how => {
  const { id, threadId, path, sendId, sends } = await heldChat();
  const text = "Read the next page", next = "Read the last page";
  expect((await api("POST", path + "/messages", { threadId, text, sendId: "garden-next-page", noSteer: true })).body.queued).toBe(true);
  let body: Record<string, unknown> = { threadId };
  if (how === "named turn") {
    const { attemptId, receiptRevision, bindingEpoch, turnId } = (await api("GET", `${path}/turn-state?threadId=${threadId}&sendId=${sendId}`)).body;
    body = { contract: 1, actionId: "garden-stop-one", threadId, sendId, attemptId, receiptRevision, bindingEpoch, turnId };
  }
  const stop = await api("POST", path + "/interrupt", body);
  expect(unproven(stop), JSON.stringify(stop)).toBe(true);
  expect(await chipsOf(threadId)).toEqual([[text, "refused"]]);
  expect((await api("POST", path + "/messages", { threadId, text: next, sendId: "garden-last-page", noSteer: true })).body.queued).toBe(true);
  allowClose(threadId);
  expect((await api("POST", path + "/interrupt", { threadId })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 2500));
  // r1661, r1675: after a confirmed Stop nothing that waited starts by itself; neither message is lost
  expect({ chips: await chipsOf(threadId), sends: sends() }).toEqual({ chips: [[text, "refused"], [next, "refused"]], sends: 1 });
  expect((await sendAgain(id, threadId, "garden-last-page")).status).toBe(202);
  await expect.poll(sends, { timeout: 15000 }).toBe(2);
  expect(await chipsOf(threadId)).toEqual([[text, "refused"]]);
}, 30000);

it.each(["thread", "named turn"])("keeps a chat message waiting if the owner's %s stop comes while it is being saved", async how => {
  const { threadId, path, sendId } = await heldChat();
  const stops = () => observations().filter(row => row.stop && row.threadId === threadId).length;
  let body: Record<string, unknown> = { threadId };
  if (how === "named turn") {
    const { attemptId, receiptRevision, bindingEpoch, turnId } = (await api("GET", `${path}/turn-state?threadId=${threadId}&sendId=${sendId}`)).body;
    body = { contract: 1, actionId: "garden-stop-held", threadId, sendId, attemptId, receiptRevision, bindingEpoch, turnId };
  }
  const text = "Read the next page", db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  let pending, stop;
  try {
    pending = api("POST", path + "/messages", { threadId, text, sendId: "garden-next-page", noSteer: true });
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "busy-send")), { timeout: 3000 }).toBe(true);
    const asked = api("POST", path + "/interrupt", body);
    await expect.poll(stops, { timeout: 3000 }).toBe(1); // the engine hears it while the database is still held
    stop = await asked;
  } finally { db.close(); }
  expect(stop.status, JSON.stringify(stop)).toBe(503); // not a success: the database could not take it
  expect((await pending).status).toBe(202);
  expect(await chipsOf(threadId)).toEqual([[text, "refused"]]);
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect(stops()).toBe(1);
}, 30000);

it.each(["the working member", "another member"])("keeps a room message for %s waiting if the owner's stop comes while it is being saved", async who => {
  const other = await secondMember(), { bot, group } = await heldRoom("desktop", false, [other.id]);
  const text = "Read the second plan", threadId = group.threadId, path = `/api/groups/${group.id}`;
  const responderId = who === "another member" ? other.id : bot.id;
  const stops = () => observations().filter(row => row.stop && row.threadId === threadId).length;
  allowClose(threadId); // the engine confirms its end while the message is still on its way
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  let pending, stop;
  try {
    pending = api("POST", path + "/messages", { text, threadId, responderId, sendId: "second-room-question" });
    await new Promise(resolve => setTimeout(resolve, 300));
    stop = api("POST", path + "/interrupt", { threadId });
    await expect.poll(stops, { timeout: 3000 }).toBe(1);
  } finally { db.close(); }
  expect((await stop).status).toBe(200);
  await pending;
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect({ chips: await chipsOf(threadId), sends: observations().filter(row => row.send).length, stops: stops() }).toEqual({ chips: [[text, "refused"]], sends: 1, stops: 1 });
}, 30000);

it.each(["chat", "room"])("tells the engine of a %s once when the stop comes before its turn could be saved", async place => {
  const flag = join(fixture.info.dataDir, "hold-handover");
  writeFileSync(flag, "");
  const held = place === "chat" ? await heldChat() : await heldRoom();
  const [threadId, path] = "group" in held ? [held.group.threadId, `/api/groups/${held.group.id}`] : [held.threadId, held.path];
  const stops = () => observations().filter(row => row.stop && row.threadId === threadId).map(row => row.turnId);
  const { turnId } = observations().find(row => row.send && row.threadId === threadId);
  allowClose(threadId);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  let stop;
  try {
    rmSync(flag);
    await new Promise(resolve => setTimeout(resolve, 500));
    stop = api("POST", path + "/interrupt", { threadId });
    await expect.poll(stops, { timeout: 3000 }).toEqual([turnId]);
  } finally { db.close(); }
  expect((await stop).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(stops()).toEqual([turnId]);
  const text = "Read the last page";
  expect((await api("POST", path + "/messages", { threadId, text, sendId: "garden-last-page" })).status).toBe(202);
  await expect.poll(() => observations().filter(row => row.send && row.threadId === threadId).length, { timeout: 15000 }).toBe(2);
}, 30000);

it("keeps a room message waiting after the browser window's unproven stop", async () => {
  const { bot, group } = await heldRoom();
  const text = "Read the next page";
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text, sendId: "garden-next-page" })).body.queued).toBe(true);
  expect(unproven(await api("POST", `/api/bots/${bot.id}/interrupt`, {}))).toBe(true);
  expect(await chipsOf(group.threadId)).toEqual([[text, "refused"]]);
}, 30000);

it("keeps a room message waiting when the stop could not be saved", async () => {
  const { group } = await heldRoom();
  const text = "Read the next page", db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text, sendId: "garden-next-page" })).body.queued).toBe(true);
  db.exec("CREATE TRIGGER missed_mark BEFORE UPDATE OF state ON room_requests WHEN NEW.state='cancelled' BEGIN SELECT RAISE(ABORT,'write unavailable'); END");
  allowClose(group.threadId);
  try {
    expect((await api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId })).status).toBe(503);
    await killAndRestart(() => db.exec("DROP TRIGGER missed_mark"));
  } finally { db.close(); }
  await new Promise(resolve => setTimeout(resolve, 2000));
  expect({ chips: await chipsOf(group.threadId), sends: observations().filter(row => row.send).length }).toEqual({ chips: [[text, "refused"]], sends: 1 });
}, 30000);

it("keeps approved work paused after a stop that could not save it", async () => {
  const { id, threadId, path, sends } = await heldChat();
  const flag = (name: string) => join(fixture.info.dataDir, name);
  writeFileSync(flag("park-card"), JSON.stringify({ id, threadId }));
  await expect.poll(() => existsSync(flag("card-ready"))).toBe(true);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  writeFileSync(flag("deny-roster"), "");
  await api("POST", path + "/interrupt", { threadId });
  await killAndRestart(() => rmSync(flag("deny-roster")));
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(sends()).toBe(1);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  await expect.poll(sends, { timeout: 8000 }).toBe(2);
}, 30000);

it.each(["chat", "older chat", "room"])("treats two quick stops as one in a %s", async where => {
  const text = "Read the next page";
  const chat = where === "room" ? undefined : await heldChat();
  const group = chat ? undefined : (await heldRoom()).group;
  const threadId: string = chat ? chat.threadId : group.threadId, path = chat ? chat.path : `/api/groups/${group.id}`;
  expect((await api("POST", path + "/messages", { threadId, text, sendId: "garden-next-page", ...(where === "room" ? {} : { noSteer: true }) })).body.queued).toBe(true);
  allowClose(threadId);
  const body = where === "chat" ? { threadId, queueIds: [] } : { threadId };
  const answers = await Promise.all([api("POST", path + "/interrupt", body), api("POST", path + "/interrupt", body)]);
  expect(answers.map(answer => [answer.status, answer.body.unconfirmed])).toEqual([[200, undefined], [200, undefined]]);
  await new Promise(resolve => setTimeout(resolve, 2500));
  // r1661 also holds the queue for older clients that omit queueIds.
  expect({ chips: await chipsOf(threadId), sends: observations().filter(row => row.send && row.threadId === threadId).length })
    .toEqual({ chips: [[text, "refused"]], sends: 1 });
  if (where === "older chat" && chat) {
    expect((await sendAgain(chat.id, threadId, "garden-next-page")).status).toBe(202);
    await expect.poll(chat.sends, { timeout: 8000 }).toBe(2);
    expect(await chipsOf(threadId)).toEqual([]);
  }
}, 30000);

it("keeps every member's and every sender's message waiting, in its order, after stop everything", async () => {
  const { bot, group } = await heldRoom();
  const texts = ["Read page one", "Read page two", "Read page three"];
  const ids: string[] = [];
  for (const [i, text] of texts.entries()) {
    const { body } = await api("POST", `/api/groups/${group.id}/messages`, { text, sendId: `garden-page-number-${i}` });
    expect(body.queued).toBe(true);
    ids.push(body.queueId);
  }
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { setSenderSubject(db, "r", ids[1]!, "second-reader"); } finally { db.close(); }
  allowClose(group.threadId);
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { all: true })).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect({ chips: await chipsOf(group.threadId), sends: observations().filter(row => row.send).length }).toEqual({ chips: texts.map(text => [text, "refused"]), sends: 1 });
}, 30000);

it("leaves another sender's message queued when a phone stops the named turn", async () => {
  const { threadId, path, sendId } = await heldChat();
  const text = "Read the next page";
  const waiting = (await api("POST", path + "/messages", { threadId, text, sendId: "garden-next-page", noSteer: true })).body;
  expect(waiting.queued).toBe(true);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    setSenderSubject(db, "s", String(db.prepare("SELECT queue_id FROM owner_sends WHERE send_id=?").get(sendId)!.queue_id), null);
    setSenderSubject(db, "s", waiting.queueId, "second-reader");
  } finally { db.close(); }
  const { attemptId, receiptRevision, bindingEpoch, turnId } = (await api("GET", `${path}/turn-state?threadId=${threadId}&sendId=${sendId}`)).body;
  const token = String(process.env.MURAGE_TEST_DOOR_TOKEN);
  const stop = await fetch(fixture.info.url + path + "/interrupt", {
    method: "POST", headers: { "content-type": "application/json", "x-murage-companion": "1", "x-murage-door-token": token, "x-murage-companion-token": token },
    body: JSON.stringify({ contract: 1, actionId: "garden-stop-one", threadId, sendId, attemptId, receiptRevision, bindingEpoch, turnId }),
  });
  const answer = { status: stop.status, body: await stop.json() };
  expect(unproven(answer), JSON.stringify(answer)).toBe(true);
  expect(observations().some(row => row.stop && row.threadId === threadId)).toBe(true);
  expect(await chipsOf(threadId)).toEqual([[text, "queued"]]);
}, 30000);

async function secondMember() {
  const other = (await api("POST", "/api/bots", { name: "Second member", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } })).body.bot;
  expect((await api("PATCH", `/api/bots/${other.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return other;
}
it("a call's stop keeps a question pinned to another member waiting", async () => {
  const other = await secondMember(), { group } = await heldRoom("desktop", false, [other.id]);
  const text = "Read the second plan", threadId = group.threadId;
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text, responderId: other.id, sendId: "second-room-question" })).body.queued).toBe(true);
  allowClose(threadId);
  await api("POST", `/api/groups/${group.id}/interrupt`, { threadId, queueIds: [] });
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect({ chips: await chipsOf(threadId), sends: observations().filter(row => row.send).length }).toEqual({ chips: [[text, "refused"]], sends: 1 });
}, 30000);
it("a call's stop keeps a question still on its way waiting when nobody answers", async () => {
  const other = await secondMember(), { group, state } = await heldRoom("desktop", false, [other.id]);
  const text = "Read the second plan", threadId = group.threadId, path = `/api/groups/${group.id}`;
  const flag = (name: string) => join(fixture.info.dataDir, name);
  allowClose(threadId);
  expect((await api("POST", path + "/interrupt", { threadId })).status).toBe(200);
  await expect.poll(async () => (await state()).busyBotId ?? null, { timeout: 15000 }).toBe(null);
  writeFileSync(flag("pause-admission"), "");
  const pending = api("POST", path + "/messages", { text, threadId, responderId: other.id, sendId: "second-room-question" });
  try {
    await expect.poll(() => existsSync(flag("admission-wait"))).toBe(true);
    await api("POST", path + "/interrupt", { threadId, queueIds: [] });
  } finally { writeFileSync(flag("allow-admission"), ""); }
  await pending;
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect({ chips: await chipsOf(threadId), sends: observations().filter(row => row.send).length }).toEqual({ chips: [[text, "refused"]], sends: 1 });
}, 30000);

/** The owner's Send again of the one held message, with the receipt as the app has it. */
async function sendAgain(id: string, threadId: string, sendId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    const old = db.prepare("SELECT * FROM send_attempts WHERE send_id=?").get(sendId)!;
    const chip = db.prepare("SELECT stop_gen FROM owner_sends WHERE send_id=?").get(sendId)!;
    const answer = await api("POST", `/api/bots/${id}/send-actions`, { contract: 1, kind: "resend", actionId: "garden-again", threadId, sendId, attemptId: old.attempt_id,
      receiptRevision: old.revision, bindingEpoch: old.binding_epoch, replacementSendId: "garden-again-page", stopGen: chip.stop_gen, confirmDuplicate: false });
    return { status: answer.status, code: answer.body.code };
  } finally { db.close(); }
}
it.each([true, false])("lets a held message be sent again after a named stop (confirmed: %s)", async closes => {
  const { id, threadId, path, sendId } = await heldChat();
  const waiting = "garden-next-page";
  expect((await api("POST", path + "/messages", { threadId, text: "Read the next page", sendId: waiting, noSteer: true })).body.queued).toBe(true);
  const turnState = async (target: string) => (await api("GET", `${path}/turn-state?threadId=${threadId}&sendId=${target}`)).body;
  await expect.poll(() => turnState(sendId), { timeout: 8000 }).toMatchObject({ state: "running", actions: { stop: true } });
  const { attemptId, receiptRevision, bindingEpoch, turnId } = await turnState(sendId);
  if (closes) allowClose(threadId);
  const stop = await api("POST", path + "/interrupt", { contract: 1, actionId: "garden-stop-one", threadId, sendId, attemptId, receiptRevision, bindingEpoch, turnId });
  expect(stop).toMatchObject(closes
    ? { status: 200, body: { matched: true, stopped: true } }
    : { status: 409, body: { code: "provider_stop_unconfirmed", matched: true, stopped: false, unconfirmed: true } });
  await expect.poll(() => turnState(waiting), { timeout: 8000 }).toMatchObject({
    state: "refused", delivery: "not_submitted", stopGen: expect.any(String), actions: { resend: true },
  });
  expect(await sendAgain(id, threadId, waiting)).toEqual({ status: 202, code: undefined });
}, 30000);

it("lets a held message be sent again after its routine was stopped", async () => {
  const { bot } = (await api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } })).body;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const made = await api("POST", "/api/routines", { name: "Garden check", prompt: "Read the garden plan", botId: bot.id, runOn: "ember", schedule: { type: "once", at: Date.now() + 3_600_000 }, durationMinutes: 30 });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const started = await api("POST", `/api/routines/${made.body.routine.id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const sends = () => observations().filter(row => row.send);
  await expect.poll(() => sends().length, { timeout: 15000 }).toBe(1);
  const threadId = sends()[0].threadId;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "Read the next page", sendId: "garden-next-page", noSteer: true })).body.queued).toBe(true);
  const { group } = (await api("POST", "/api/groups", { name: "Garden room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "Read the second plan" })).status).toBe(202);
  await expect.poll(() => sends().length, { timeout: 15000 }).toBe(2);
  allowClose(threadId);
  const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, {});
  expect(stop.status, JSON.stringify(stop)).toBe(200);
  expect(await chipsOf(threadId)).toEqual([["Read the next page", "refused"]]);
  expect(await sendAgain(bot.id, threadId, "garden-next-page")).toEqual({ status: 202, code: undefined });
}, 45000);

it("keeps approved work paused when the next start cannot save it either", async () => {
  const { id, threadId, path, sends } = await heldChat();
  const flag = (name: string) => join(fixture.info.dataDir, name);
  writeFileSync(flag("park-card"), JSON.stringify({ id, threadId }));
  await expect.poll(() => existsSync(flag("card-ready"))).toBe(true);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  writeFileSync(flag("deny-roster"), "Stopped by you");
  await api("POST", path + "/interrupt", { threadId });
  await killAndRestart();
  await killAndRestart(() => rmSync(flag("deny-roster")));
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(sends()).toBe(1);
  expect((await api("POST", path + "/held-continuations/approved-work/retry", { threadId })).status).toBe(200);
  await expect.poll(sends, { timeout: 8000 }).toBe(2);
  // a note whose work is gone ends at the next start
  const notes = join(dirname(fixture.info.dataDir), `.${basename(fixture.info.dataDir)}-refused-sends`);
  writeFileSync(notes, readFileSync(notes, "utf8").replace(/^ {45}/, "held-" + "a".repeat(40)));
  await fixture.restart();
  expect(readFileSync(notes, "utf8").trim()).toBe("");
}, 60000);
