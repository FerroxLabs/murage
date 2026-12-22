// SPDX-License-Identifier: AGPL-3.0-or-later
// c28 S4 (ASTRA :17964 H2, P2): a routine the owner scheduled keeps the level the owner picked in the service turn's No limits
// fact. Real path: a booted server, a real scheduled run (runNow on a past once-schedule: triggerSource "schedule"), the real
// startTurn -> servicePermissions.bindServiceTurn facts (index.ts), read back through the real serviceNoLimits
// (service-no-limits.ts) while the turn is live. Owners: this witness = q1025-c28; service wiring = MAIN.
// Fixture state only: for a "legacy" row the stored record the facts read carries no level marker (a pre-1.0.19 bot,
// revision 0). A probe samples serviceNoLimits for the bound generation and records the origin it was judged on.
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
globalThis.__c28Legacy=botId=>{const p=plan();return p.botId===botId&&p.legacy===true;};
globalThis.__c28Strip=bot=>{if(!bot)return bot;const {permissionExplicit,permissionRev,...rest}=bot;return rest;};
globalThis.__c28Watch=(botId,noLimits,origin)=>{
 if(plan().botId!==botId)return;
 const seen=new Set();let anyTrue=false,n=0;
 const timer=setInterval(()=>{try{seen.add(origin());if(noLimits())anyTrue=true;}catch{}
  if(++n<80)return;clearInterval(timer);fs.appendFileSync(events,JSON.stringify({kind:'end',botId,anyTrue,origins:[...seen]})+'\\n');},100);
};
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 let source=fs.readFileSync(new URL(url),'utf8');
 const anchor=": store.bot(bot.id) ?? live) };\\n        });\\n";
 const found=source.split(anchor).length-1;if(found!==1)throw Error('c28 fixture anchor moved ('+found+')');
 source=source.replace(anchor,": (globalThis.__c28Legacy(bot.id) ? globalThis.__c28Strip(store.bot(bot.id)) : store.bot(bot.id)) ?? live) };\\n        });\\n      globalThis.__c28Watch(bot.id, () => serviceNoLimits(run.generation, threadId, bot.id), () => decisionNoLimitsOrigin(dispatchProvenance));\\n");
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

// One scheduled routine of a No limits bot; the turn holds so the probe samples it live.
async function scheduledServiceTurn(row: string, legacy: boolean, permissionMode?: string) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === "verification");
  const bot = (await api("POST", "/api/bots", { name: "Service routine " + row, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  writeFileSync(dataFile("c28-plan.json"), JSON.stringify({ botId: bot.id, legacy }));
  const made = await api("POST", "/api/routines", { botId: bot.id, name: "Service " + row, prompt: "Hold __fixture_hold_authority__", ...(permissionMode ? { permissionMode } : {}), schedule: { type: "once", at: Date.now() - 1000 }, runNow: true });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const runs = async () => ((await api("GET", "/api/routines")).body.runs as any[]).filter(run => run.routineId === made.body.routine.id);
  try {
    await expect.poll(async () => (await runs())[0]?.triggerSource, { timeout: 60_000 }).toBe("schedule");
    await expect.poll(() => events().some(e => e.kind === "end" && e.botId === bot.id), { timeout: 60_000 }).toBe(true);
    const end = events().find(e => e.kind === "end" && e.botId === bot.id);
    // The bound turn was judged as the owner's scheduled routine.
    expect(end.origins).toContain("routine");
    return end.anyTrue as boolean;
  } finally {
    writeFileSync(dataFile("c28-plan.json"), "{}");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: (await runs())[0]?.threadId ?? bot.threadId });
  }
}

it("c28 S4 real startTurn -> bindServiceTurn -> serviceNoLimits: a scheduled routine of an unmarked No limits bot keeps No limits", async () => {
  expect(await scheduledServiceTurn("legacy", true)).toBe(true);
}, 240_000);

it("c28 S4 control: the owner's lower routine ceiling (Auto) keeps the service turn below No limits", async () => {
  expect(await scheduledServiceTurn("auto-ceiling", true, "auto")).toBe(false);
}, 240_000);
