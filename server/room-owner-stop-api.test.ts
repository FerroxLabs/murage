import { PROVIDER_STOP_UNCONFIRMED_LINE } from "../shared/engine-close-copy.ts";
import { stopEverywhereFromPhone } from "./testing/paired-phone-door.ts";
import { sendUnsignedRoomMessage, transcriptReaders } from "./testing/transcript-readers.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const serverDir = dirname(fileURLToPath(import.meta.url));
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
    const {PiDriver}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers/pi.ts")).href)});
    const create=PiDriver.create;
    PiDriver.create=async function(input){
      const instance=await create.call(this,input);if(input.instanceId!=='ownerHold')return instance;
      const adapter=instance.adapter,stop=adapter.interruptTurn.bind(adapter),observe=adapter.awaitTurnTeardown.bind(adapter);
      const log=row=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'owner-stop.jsonl'),JSON.stringify(row)+'\\n');
      const send=adapter.sendTurn.bind(adapter);
      adapter.sendTurn=async input=>{const result=await send(input);log({send:true,threadId:input.threadId,turnId:result.turnId});return result};
      adapter.interruptTurn=async(threadId,turnId)=>{log({stop:true,threadId,turnId});
        if(fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'owner-retry')))return stop(threadId,turnId);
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
}, 30000);
afterEach(async () => { await fixture?.close(); });

async function heldRoom(source: "desktop" | "unsigned" | "goal" = "desktop") {
  const made = await api("POST", "/api/bots", { name: "Stopped member", modelSelection: { instanceId: "ownerHold", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const created = await api("POST", "/api/groups", { name: "Owner stop room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status).toBe(201);
  const group = created.body.group;
  const state = async () => (await api("GET", "/api/bots?messages=0")).body.groups.find((candidate: any) => candidate.id === group.id);
  writeFileSync(join(fixture.info.dataDir, "owner-stop.jsonl"), "");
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
  await expect.poll(() => observations().filter(row => row.send).length, { timeout: 15000 }).toBe(1);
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
