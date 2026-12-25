// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, family (a) on a started server (REVIEW-FENCEG3-OPUS-1216 finding 1a; cl-fencegate2 SELFCHECK "OPEN, with a plan"). Owners: these
// witnesses = MC63 (cl-fencegate3); the gate's Forget read (result-egress.ts recordedByForget) = MC63 (cl-fencegate1); the ask route
// (handoff-boundary.ts askBotRoute) = its module owner; the word Forget (memory/forget-one.ts) = q1025-memraw-forget. OPEN NO-OWNER: none.
// A real server, real HTTP. An asker holds a turn (a routine) and calls ask_bot on a worker shared from another section, so the ask runs as
// shared work and the route waits on it (waitSharedRequest). The worker answers with the word. A preload hook pauses the route once the wait
// has settled; the real forgetOne then runs in the server's process with the worker's reach (its chats; the asker's turn is not stopped), and
// the route goes on to hand the answer back.
//   ASK-FORGET  the tool reply after the Forget is a line with no word (the gate's neutral line), never the worker's words
//   ASK-CLEAN   control: the same ask with no Forget hands the worker's words back (the path carries them)
// Mutant gatecheck (the gate's Forget read dropped, result-egress.ts) kills ASK-FORGET. Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { writeWhole } from "./testing/whole-file.ts";

const WORD = "Quillmarsh";
// murage-status.ts result_unavailable: the line the gate gives a result a Forget recorded (a MurageStatus keeps its words private)
const RESULT_UNAVAILABLE = "(that result is no longer available)";
const SERVER = join(import.meta.dirname);
let fixture: VerificationServer;
let boots: number | undefined;
let headers: Record<string, string> = {};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
type Turn = { token: string; botId: string; threadId: string };
const dumpToken = (tag: string, botId: string, marker: string): Turn | null => {
  let lines: string[];
  try { lines = readFileSync(dataFile(`dumps${tag}.jsonl`), "utf8").split("\n").filter(Boolean); } catch { return null; }
  for (const line of lines) {
    try {
      const dump = withTurnSecrets(JSON.parse(line));
      const env = dump.mcpConfig.mcpServers.agents.env;
      if (env.MURAGE_BOT_ID !== botId || !JSON.stringify(dump.prompt ?? "").includes(marker)) continue;
      return { token: env.MURAGE_COMMS_TOKEN, botId: env.MURAGE_BOT_ID, threadId: env.MURAGE_THREAD_ID };
    } catch { /* a line being written */ }
  }
  return null;
};
async function until<T>(read: () => T | null | undefined | false, ms = 60_000, what = "a condition"): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const call = (turn: Turn, path: string, body: Record<string, unknown>) => fetch(fixture.info.url + path, { method: "POST",
  headers: { authorization: `Bearer ${turn.token}`, "content-type": "application/json" }, body: JSON.stringify({ fromBotId: turn.botId, fromThreadId: turn.threadId, ...body }) });

// the asker's instance holds its turn on HOLDA; the worker's instance answers with the word at once (both dump every turn, for the tokens)
const instrumentation = `
  const fs=await import('node:fs');const path=await import('node:path');
  const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  process.env.MURAGE_MEMCORE='1';
  const dumpEnv=(tag)=>({FAKE_CLAUDE_DUMP:path.join(data,'dump'+tag+'.json'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(data,'dumps'+tag+'.jsonl')});
  cfg.instances.holdA={...cfg.instances.verification,displayName:'Hold A',environment:{...dumpEnv('A'),FAKE_CLAUDE_HOLD_MARKER:'HOLDA',FAKE_CLAUDE_HOLD_GATE:path.join(data,'gateA'),FAKE_CLAUDE_HOLD_SEEN:path.join(data,'seenA')}};
  cfg.instances.holdW={...cfg.instances.verification,displayName:'Hold W',environment:{...dumpEnv('W'),FAKE_CLAUDE_REPLIES:JSON.stringify(Array(8).fill('${WORD} is the code name we use')),FAKE_CLAUDE_REPLY_STATE:path.join(data,'replyW')}};
  fs.writeFileSync(file,JSON.stringify(cfg));
  // the pause: with fg3-arm present, the next shared ask stops right after its wait settled (fg3-entered) until fg3-release exists
  globalThis.__fg3Pause=async()=>{
    const arm=path.join(data,'fg3-arm'),entered=path.join(data,'fg3-entered'),release=path.join(data,'fg3-release');
    if(!fs.existsSync(arm))return;
    fs.rmSync(arm);fs.writeFileSync(entered,'');
    while(!fs.existsSync(release))await new Promise(resolve=>setTimeout(resolve,20));
    fs.rmSync(release,{force:true});fs.rmSync(entered,{force:true});
  };
  const anchor=${JSON.stringify("const settled = await waitSharedRequest(queued.request.id);")};
  const {registerHooks}=await import('node:module');
  registerHooks({load(url,context,next){
    if(url.split('?')[0]!==${JSON.stringify(pathToFileURL(join(SERVER, "handoff-boundary.ts")).href)})return next(url,context);
    const source=fs.readFileSync(new URL(url.split('?')[0]),'utf8');
    if(source.split(anchor).length!==2)throw Error('shared wait anchor changed');
    return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+' await (globalThis as any).__fg3Pause?.();')};
  }});
  // the live word Forget, as memory/routes.ts calls it (liveforget-fixture.ts): fg3-forget.json {words, reach} -> fg3-forgot.json
  setInterval(async()=>{
    const request=path.join(data,'fg3-forget.json');
    if(!fs.existsSync(request))return;
    const {words,reach}=JSON.parse(fs.readFileSync(request,'utf8'));fs.rmSync(request);
    const {forgetOne}=await import(${JSON.stringify(pathToFileURL(join(SERVER, "memory", "forget-one.ts")).href)});
    let reply;try{const body=await forgetOne(words,reach);reply={status:200,messages:body.messages};}catch(error){reply={status:error.status??500,message:String(error.message)};}
    const forgot=path.join(data,'fg3-forgot.json');fs.writeFileSync(forgot+'.part',JSON.stringify(reply));fs.renameSync(forgot+'.part',forgot);
  },20).unref();
`;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 90_000, instrumentationSource: instrumentation });
  const proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  await makeWorlds(["clean", "forget"]);
  // the server process after the one restart, so ASK-FORGET can show no restart came between the clean ask and its Forget
  boots = fixture.info.pid;
}, 180_000);
afterAll(async () => {
  try { writeFileSync(dataFile("gateA"), "go"); writeFileSync(dataFile("fg3-release"), ""); } catch { /* closing */ }
  await fixture?.close();
});

/** Per label, an asker (Sales) and a worker shared with every team (Design), so the asker's ask reaches the worker as shared work. Every
 *  world is made up front with the one restart the sharing needs (bots.json), so ASK-FORGET's Forget meets a started server that has
 *  already served ASK-CLEAN's ask: no restart sits between the setup and the Forget (REVIEW-FENCEG7-ASTRA-1216 item 6, cl-fenceg8). */
const worlds: Record<string, Record<string, { id: string; threadId: string }>> = {};
async function makeWorlds(labels: string[]) {
  for (const label of labels) {
    const made: Record<string, { id: string; threadId: string }> = {};
    // each world has its own two teams: one chief per team, so the worlds made together stay apart
    for (const [key, tag, section] of [["Asker", "A", `Sales ${label}`], ["Worker", "W", `Design ${label}`]] as const) {
      const wanted = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hold" + tag);
      const bot = await api("POST", "/api/bots", { name: `${key} ${label}`, modelSelection: { instanceId: "hold" + tag, model: wanted.models.options[0].id } });
      expect(bot.status).toBe(201);
      expect((await api("PATCH", `/api/bots/${bot.body.bot.id}`, { section, computer: "off", browser: false, composio: false, approvePeerComms: false })).status).toBe(200);
      made[key] = bot.body.bot;
    }
    worlds[label] = made;
  }
  await fixture.stop();
  const file = dataFile("bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
  for (const made of Object.values(worlds)) {
    Object.assign(bots.find((b: any) => b.id === made.Worker.id), { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() });
    Object.assign(bots.find((b: any) => b.id === made.Asker.id), { chiefOfStaff: true });
  }
  writeFileSync(file, JSON.stringify(bots));
  await fixture.restart();
  const proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string };
  headers["x-murage-surface-secret"] = proof.secret;
}

/** The asker's held routine turn asks the worker; with `forget`, the worker's reach forgets the word once the wait has settled. */
async function askOnce(label: string, forget: boolean) {
  const w = worlds[label]!;
  rmSync(dataFile("gateA"), { force: true });
  const marker = `HOLDA sweep ${label}`;
  const created = await api("POST", "/api/routines", { name: `fg3 ${label}`, prompt: marker, botId: w.Asker.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await api("POST", `/api/routines/${created.body.routine.id}/run`)).status).toBe(201);
  const asker = await until(() => dumpToken("A", w.Asker.id, marker), 60_000, "the asker's held turn");
  writeFileSync(dataFile("fg3-arm"), "");
  const asking = call(asker, "/api/internal/ask-bot", { toBotId: w.Worker.id, message: `please help ${label}` }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) as any }));
  await until(() => existsSync(dataFile("fg3-entered")), 60_000, "the shared ask past its wait");
  const worker = await until(() => dumpToken("W", w.Worker.id, `please help ${label}`), 60_000, "the worker's turn");
  let forgot: unknown = null;
  if (forget) {
    // the worker's request settled before its turn has closed: a Forget then is refused 409 (the turn could not be stopped yet), so it is
    // asked again once the worker is idle (bounded; setup still requires a 200)
    for (let attempt = 0; attempt < 20; attempt++) {
      const idle = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === worker.botId)?.busy === false;
      for (const until2 = Date.now() + 15_000; !(await idle()) && Date.now() < until2;) await sleep(200);
      writeWhole(dataFile("fg3-forget.json"), JSON.stringify({ words: [WORD], reach: { botId: worker.botId, threadId: worker.threadId } }));
      await until(() => existsSync(dataFile("fg3-forgot.json")));
      forgot = JSON.parse(readFileSync(dataFile("fg3-forgot.json"), "utf8"));
      rmSync(dataFile("fg3-forgot.json"), { force: true });
      if ((forgot as { status: number }).status !== 409) break;
      console.log(`[ASK-FORGET] Forget refused, asked again: ${JSON.stringify(forgot)}`);
      await sleep(500);
    }
  }
  writeFileSync(dataFile("fg3-release"), "");
  const reply = await asking;
  await until(() => !existsSync(dataFile("fg3-entered")));
  writeFileSync(dataFile("gateA"), "go");
  return { reply, forgot };
}

it("ASK-CLEAN (control): with no Forget the shared ask hands the worker's words back", async () => {
  const { reply } = await askOnce("clean", false);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(String(reply.body?.text ?? ""), JSON.stringify(reply.body)).toContain(WORD);
}, 240_000);

it("ASK-FORGET: a Forget committed while the shared ask's route is past its wait: the tool reply is the gate's neutral line", async () => {
  const { reply, forgot } = await askOnce("forget", true);
  expect(fixture.info.pid, "setup: the same started server, no restart since the worlds were made").toBe(boots);
  expect(forgot, "setup: the live Forget ran and took a line").toMatchObject({ status: 200 });
  expect((forgot as { messages: number }).messages, "setup: the worker's answer was a line the Forget took").toBeGreaterThan(0);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  // exactly the gate's line for a result a Forget recorded (result-egress.ts flags.recorded -> result_unavailable), not any word-free text
  expect({ text: reply.body?.text, word: JSON.stringify(reply.body).includes(WORD) }, JSON.stringify(reply.body))
    .toEqual({ text: RESULT_UNAVAILABLE, word: false });
}, 240_000);
