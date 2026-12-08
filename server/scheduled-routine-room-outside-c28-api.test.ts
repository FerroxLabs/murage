// SPDX-License-Identifier: AGPL-3.0-or-later
// c28 (ASTRA :17964 H1): a scheduled project-room routine whose outside-content store fails to open continues only on a
// marked level. An unmarked No limits record (no permissionExplicit, revision 0: a pre-1.0.19 bot) refuses at the room
// dispatch guard (index.ts runGroupMemberTurnDispatch, beginGuardedOutsideTurn -> continueWithoutOutsideStore).
// Owners: this witness = q1025-c28; the room dispatch and the outside store = MAIN wiring.
// Real path: a booted server, a real scheduled run (runNow on a past once-schedule: triggerSource "schedule"), the real room
// member dispatch, the real decisionNoLimitsOrigin ('routine' at the dispatch guard) and the real continueWithoutOutsideStore.
// The instrumentation sets only fixture state: the store is down at the dispatch guard (OR-ed in front of the unchanged
// guard), and for a "legacy" row the member's stored record carries no level marker and no live run row backs the thread
// (the case ASTRA names: a room request whose run row is gone). A probe after the guard records whether the turn went on.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, desktop: Record<string, string>;
const instrumentation = `
const fs=await import('node:fs'),path=await import('node:path'),{registerHooks}=await import('node:module');
const root=process.env.MURAGE_DATA_DIR,planFile=path.join(root,'c28-plan.json'),events=path.join(root,'c28-events.jsonl');
const plan=()=>{try{return JSON.parse(fs.readFileSync(planFile,'utf8'));}catch{return {};}};
const note=(kind,threadId)=>fs.appendFileSync(events,JSON.stringify({kind,threadId})+'\\n');
globalThis.__c28Down=threadId=>{const p=plan();const hit=p.threadId===threadId;if(hit)note('down',threadId);return hit;};
globalThis.__c28Past=threadId=>note('past',threadId);
globalThis.__c28Legacy=threadId=>{const p=plan();return p.threadId===threadId&&p.legacy===true;};
globalThis.__c28Strip=bot=>{if(!bot)return bot;const {permissionExplicit,permissionRev,...rest}=bot;return rest;};
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 let source=fs.readFileSync(new URL(url),'utf8');
 const patch=(name,anchor,replacement)=>{const found=source.split(anchor).length-1;if(found!==1)throw Error('c28 fixture anchor moved: '+name+' ('+found+')');source=source.replace(anchor,replacement);};
 patch('dispatch','!beginGuardedOutsideTurn(threadId, instance.instanceId, undefined, roomResumedOutside) && !continueWithoutOutsideStore(','(globalThis.__c28Down(threadId) || !beginGuardedOutsideTurn(threadId, instance.instanceId, undefined, roomResumedOutside)) && !continueWithoutOutsideStore(');
 patch('past','        throw Object.assign(new Error(outsideRefusalMessage()), { status: 409 });\\n      }\\n      if (roomOutsideMark)','        throw Object.assign(new Error(outsideRefusalMessage()), { status: 409 });\\n      }\\n      globalThis.__c28Past(threadId);\\n      if (roomOutsideMark)');
 patch('legacy','  const profile = store.bot(botId);\\n  const routineLevel = routineRunLevel(threadId, botId);','  const profile = globalThis.__c28Legacy(threadId) ? globalThis.__c28Strip(store.bot(botId)) : store.bot(botId);\\n  const routineLevel = globalThis.__c28Legacy(threadId) ? null : routineRunLevel(threadId, botId);');
 return {format:'module-typescript',shortCircuit:true,source};
}});
`;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const events = () => existsSync(dataFile("c28-events.jsonl")) ? readFileSync(dataFile("c28-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

// One scheduled room routine of a No limits bot with the outside store down at the dispatch guard.
// Returns whether the member's turn went on past that guard.
async function scheduledRoomRun(row: string, legacy: boolean) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === "verification");
  const bot = (await api("POST", "/api/bots", { name: "Room routine " + row, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const project = await api("POST", "/api/projects", { clientId: "c28-room-" + row, purpose: "Scheduled room routine", mode: "bots", members: [bot.id], leadBotId: bot.id });
  expect(project.status).toBe(200);
  const thread = project.body.group.threadId;
  writeFileSync(dataFile("c28-plan.json"), JSON.stringify({ threadId: thread, legacy }));
  const made = await api("POST", "/api/routines", { botId: bot.id, name: "Room " + row, prompt: "Say fixture complete.", target: "room-goal", groupId: project.body.group.id, schedule: { type: "once", at: Date.now() - 1000 }, runNow: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const runs = async () => ((await api("GET", "/api/routines")).body.runs as any[]).filter(run => run.routineId === made.body.routine.id);
  try {
    // The run is the scheduler's own (not a manual run), and the member's dispatch reached the guard the store is down at.
    await expect.poll(async () => (await runs())[0]?.triggerSource, { timeout: 60_000 }).toBe("schedule");
    await expect.poll(() => events().some(e => e.kind === "down" && e.threadId === thread), { timeout: 60_000 }).toBe(true);
    // Settle: the turn went on past the guard, or the run is no longer running.
    await expect.poll(async () => events().some(e => e.kind === "past" && e.threadId === thread) || !["queued", "running", "waiting"].includes((await runs())[0]?.status), { timeout: 60_000 }).toBe(true);
    return events().some(e => e.kind === "past" && e.threadId === thread);
  } finally {
    writeFileSync(dataFile("c28-plan.json"), "{}");
    await api("POST", `/api/groups/${project.body.group.id}/interrupt`, {});
  }
}

it("c28 R2 room dispatch (index.ts beginGuardedOutsideTurn -> continueWithoutOutsideStore): a scheduled routine of an unmarked No limits bot refuses when the outside store is down", async () => {
  expect(await scheduledRoomRun("dispatch-legacy", true)).toBe(false);
}, 240_000);

it("c28 R3 control: the same scheduled room routine on a marked level (its resolved routine ceiling) still goes on with the wipe check", async () => {
  expect(await scheduledRoomRun("dispatch-marked", false)).toBe(true);
}, 240_000);
