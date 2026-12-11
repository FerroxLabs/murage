// SPDX-License-Identifier: AGPL-3.0-or-later
// c28 (ASTRA :17964 H1, ASTRA 7fb84403fc precheck): the room START guard (index.ts runGroupMemberTurnDispatch, openOutsideTurn ->
// continueWithoutOutsideStore) judges origin 'routine' only on a re-entry with the room request already running: the first start
// of a scheduled room routine sees 'unattended' (no claimed request yet). This witness drives the real re-entry: a memory revoke at
// the first dispatch re-dispatches the member turn (finish("memory_revoked") -> runGroupMemberTurn with memoryRedispatch 1), and the
// re-entered start guard reads origin 'routine'. An unmarked No limits record (no permissionExplicit, revision 0: a pre-1.0.19 bot)
// refuses there when the outside-content store fails to open; a marked level goes on with the wipe check.
// Owners: this witness = q1025-c28; the room dispatch, the memory re-dispatch and the outside store = MAIN wiring.
// Real path: a booted server, a real scheduled run (runNow on a past once-schedule: triggerSource "schedule"), the real room member
// dispatch and re-dispatch, the real decisionNoLimitsOrigin and the real continueWithoutOutsideStore. The instrumentation sets only
// fixture state: one MEMORY_CONTEXT_REVOKED at the first dispatch, the store down at the re-entered start guard (OR-ed in front of
// the unchanged guard), and for a "legacy" row the member's stored record carries no level marker. Probes record the origin the
// guard judged and whether the turn went on past it.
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
const note=(kind,threadId,extra)=>fs.appendFileSync(events,JSON.stringify({kind,threadId,...extra})+'\\n');
globalThis.__c28Revoke=(threadId,redispatch)=>{const hit=plan().threadId===threadId&&redispatch===0;if(hit)note('revoke',threadId,{redispatch});return hit;};
globalThis.__c28StartDown=(threadId,redispatch,origin)=>{const hit=plan().threadId===threadId&&redispatch>0;if(hit)note('down',threadId,{redispatch,origin});return hit;};
globalThis.__c28StartPast=(threadId,redispatch)=>{if(plan().threadId===threadId)note('past',threadId,{redispatch});};
globalThis.__c28Legacy=threadId=>{const p=plan();return p.threadId===threadId&&p.legacy===true;};
globalThis.__c28Strip=bot=>{if(!bot)return bot;const {permissionExplicit,permissionRev,...rest}=bot;return rest;};
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 let source=fs.readFileSync(new URL(url),'utf8');
 const patch=(name,anchor,replacement)=>{const found=source.split(anchor).length-1;if(found!==1)throw Error('c28 fixture anchor moved: '+name+' ('+found+')');source=source.replace(anchor,replacement);};
 const startGuard='!continueWithoutOutsideStore(roomOwnerAudience ? decisionNoLimitsOrigin(roomProvenance) : "guest", bot)) {\\n    throw Object.assign(new Error(outsideRefusalMessage()), { status: 409 });\\n  }\\n';
 patch('start','  if (!openOutsideTurn(threadId, instance.instanceId) && '+startGuard,'  if ((globalThis.__c28StartDown(threadId, memoryRedispatch, roomOwnerAudience ? decisionNoLimitsOrigin(roomProvenance) : "guest") || !openOutsideTurn(threadId, instance.instanceId)) && '+startGuard+'  globalThis.__c28StartPast(threadId, memoryRedispatch);\\n');
 patch('revoke','      if (!beginGuardedOutsideTurn(threadId, instance.instanceId, undefined, roomResumedOutside)','      if (globalThis.__c28Revoke(threadId, memoryRedispatch)) throw new Error("MEMORY_CONTEXT_REVOKED");\\n      if (!beginGuardedOutsideTurn(threadId, instance.instanceId, undefined, roomResumedOutside)');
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

// One scheduled room routine of a No limits bot: revoked once at its first dispatch, the store down at the re-entered start guard.
// Returns whether the re-entered turn went on past that guard.
async function scheduledRoomReentry(row: string, legacy: boolean) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === "verification");
  const bot = (await api("POST", "/api/bots", { name: "Room routine " + row, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const project = await api("POST", "/api/projects", { clientId: "c28-start-" + row, purpose: "Scheduled room routine", mode: "bots", members: [bot.id], leadBotId: bot.id });
  expect(project.status).toBe(200);
  const thread = project.body.group.threadId;
  writeFileSync(dataFile("c28-plan.json"), JSON.stringify({ threadId: thread, legacy }));
  const made = await api("POST", "/api/routines", { botId: bot.id, name: "Room " + row, prompt: "Say fixture complete.", target: "room-goal", groupId: project.body.group.id, schedule: { type: "once", at: Date.now() - 1000 }, runNow: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const runs = async () => ((await api("GET", "/api/routines")).body.runs as any[]).filter(run => run.routineId === made.body.routine.id);
  const mine = (kind: string) => events().filter(e => e.kind === kind && e.threadId === thread);
  try {
    // The run is the scheduler's own, its first dispatch was revoked, and the re-entered start guard judged origin 'routine'.
    await expect.poll(async () => (await runs())[0]?.triggerSource, { timeout: 60_000 }).toBe("schedule");
    await expect.poll(() => mine("revoke").length, { timeout: 60_000 }).toBe(1);
    await expect.poll(() => mine("down").length > 0, { timeout: 60_000 }).toBe(true);
    expect(mine("down")[0].origin, JSON.stringify(events())).toBe("routine");
    // Settle: the re-entered turn went on past the start guard, or the run is no longer running.
    await expect.poll(async () => mine("past").some(e => e.redispatch > 0) || !["queued", "running", "waiting"].includes((await runs())[0]?.status), { timeout: 60_000 }).toBe(true);
    return mine("past").some(e => e.redispatch > 0);
  } finally {
    writeFileSync(dataFile("c28-plan.json"), "{}");
    await api("POST", `/api/groups/${project.body.group.id}/interrupt`, {});
  }
}

it("c28 R4 room start re-entry (index.ts openOutsideTurn -> continueWithoutOutsideStore, origin 'routine'): an unmarked No limits bot refuses when the outside store is down", async () => {
  expect(await scheduledRoomReentry("start-legacy", true)).toBe(false);
}, 240_000);

it("c28 R5 control: the same re-entered scheduled room routine on a marked level still goes on with the wipe check", async () => {
  expect(await scheduledRoomReentry("start-marked", false)).toBe(true);
}, 240_000);
