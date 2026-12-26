// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, Astra High 2 on a started server (REVIEW-FENCEG3-ASTRA-1216 High 2; cl-fencegate3 SELFCHECK "OPEN, with a plan"; REVIEW-FENCEG7-ASTRA-1216
// item 6). Owners: these witnesses = MC63 (cl-fenceg8); the gate's Forget read (result-egress.ts recordedByForget) = MC63 (cl-fencegate1); the card
// delivery (handoff-boundary.ts runDeliverCardResult, index.ts deliverCardResult) and the executor's boot sweep (project-card-executor.ts
// sweepOwedDeliveries) = their module owner; the word Forget (memory/forget-one.ts) = q1025-memraw-forget. OPEN NO-OWNER: none.
// A real server, real HTTP. An owner card runs on a member whose engine answers with the word. A load hook makes the card's room delivery throw
// while a file exists, so the delivery stays owed (the executor keeps its row when the delivery throws). With the delivery owed, the real
// forgetOne runs in the server's process (owner reach). The server stops, the file goes, and the server starts again: the boot sweep delivers.
//   OWED-FORGET  the owed delivery swept at boot after the Forget writes no new line holding the word in the project room (lines the room
//                already held stay, as a Forget leaves chats)
//   OWED-CLEAN   control: the same flow with no Forget delivers the member's words to the room
// Mutant gatecheck (the gate's Forget read dropped, result-egress.ts) kills OWED-FORGET. Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { writeWhole } from "./testing/whole-file.ts";

const WORD = "Marrowgate";
const SERVER = join(import.meta.dirname);
let fixture: VerificationServer;
let proof = "";
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const authorize = async () => { proof = ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret; };

// the member's engine answers every turn with the word; the delivery throws while fg8-owe exists; fg8-forget.json -> the live forgetOne -> fg8-forgot.json
const instrumentation = `${CARD_1025_INSTRUMENTATION}
  const fs=await import('node:fs');const path=await import('node:path');
  const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  process.env.MURAGE_MEMCORE='1';
  cfg.instances.wordy={...cfg.instances.verification,displayName:'Wordy fixture',environment:{...(cfg.instances.verification.environment||{}),FAKE_CLAUDE_REPLIES:JSON.stringify(Array(40).fill('${WORD} is the supplier we counted')),FAKE_CLAUDE_REPLY_STATE:path.join(data,'replyWordy')}};
  fs.writeFileSync(file,JSON.stringify(cfg));
  globalThis.__fg8Owe=()=>fs.existsSync(path.join(data,'fg8-owe'));
  const anchor=${JSON.stringify("  if (runDeliverCardResult({ rows, roomMurageLine: roomStatusLine, roomRequestStillOwnerAudience, store: boundaryStoreView }, c)) return;")};
  const {registerHooks}=await import('node:module');
  registerHooks({load(url,context,next){
    const loaded=next(url,context);
    if(url.split('?')[0]!==${JSON.stringify(pathToFileURL(join(SERVER, "index.ts")).href)})return loaded;
    const source=String(loaded.source);
    if(source.split(anchor).length!==2)throw Error('card delivery anchor changed');
    return {...loaded,source:source.replace(anchor,'  if ((globalThis as any).__fg8Owe?.()) throw new Error("fixture: the card delivery stays owed");\\n'+anchor)};
  }});
  setInterval(async()=>{
    const request=path.join(data,'fg8-forget.json');
    if(!fs.existsSync(request))return;
    const {words,reach}=JSON.parse(fs.readFileSync(request,'utf8'));fs.rmSync(request);
    const {forgetOne}=await import(${JSON.stringify(pathToFileURL(join(SERVER, "memory", "forget-one.ts")).href)});
    let reply;try{const body=await forgetOne(words,reach);reply={status:200,messages:body.messages};}catch(error){reply={status:error.status??500,message:String(error.message)};}
    const forgot=path.join(data,'fg8-forgot.json');fs.writeFileSync(forgot+'.part',JSON.stringify(reply));fs.renameSync(forgot+'.part',forgot);
  },20).unref();
`;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 90_000, instrumentationSource: instrumentation });
  await authorize();
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const roomRows = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages as any[];

/** An owner card on a member that answers with the word; its room delivery is held owed, then (with `forget`) the word is forgotten, and the
 *  server restarts so the boot sweep delivers. Returns the room after the sweep. */
async function owedCard(label: string, forget: boolean) {
  const instances = (await api("GET", "/api/instances")).body.instances;
  const engine = instances.find((instance: any) => instance.instanceId === "wordy");
  const made = await api("POST", "/api/bots", { name: `Tally ${label}`, modelSelection: { instanceId: "wordy", model: engine.models.options[0].id } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const group = (await api("POST", "/api/groups", { name: `Ledger ${label}`, memberIds: [bot.id], setup: { bulletin: "Count the suppliers", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
  expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Count the suppliers" } })).status).toBe(200);
  const title = `Count suppliers ${label}`;
  const card = (await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `fg8-owed-${label}`, title, assigneeBotId: bot.id, writes: false })).body.card;
  expect(card, "setup: the card was made").toBeTruthy();
  writeFileSync(dataFile("fg8-owe"), "");
  expect((await api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: card.revision, action: "start" })).status).toBe(200);
  // the member answered in its desk (the word), and the room delivery is owed: no result line in the room yet
  let deskThreadId: string | undefined;
  await expect.poll(async () => {
    deskThreadId = (await api("GET", `/api/groups/${group.id}/board`)).body.cards.find((entry: any) => entry.id === card.id)?.deskThreadId;
    return deskThreadId ? (await roomRows(deskThreadId)).some(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "").includes(WORD)) : false;
  }, { timeout: 60_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const isResult = (m: any) => m.murage?.kind === "result" || String(m.tool?.name ?? "").includes(`result for '${title}'`);
  expect((await roomRows(group.threadId)).filter(isResult), "setup: the room delivery is owed").toHaveLength(0);
  // lines already in the room stay as they are (a Forget leaves chats, as ruled): only lines the sweep writes after it are judged
  const earlier = (await roomRows(group.threadId)).map(m => [m.id, m.role, m.kind, String(m.text ?? m.tool?.name ?? "").slice(0, 160)]);
  const known = new Set(earlier.map(row => row[0]));
  let forgot: unknown = null;
  if (forget) {
    rmSync(dataFile("fg8-forgot.json"), { force: true });
    writeWhole(dataFile("fg8-forget.json"), JSON.stringify({ words: [WORD], reach: "owner" }));
    await expect.poll(() => existsSync(dataFile("fg8-forgot.json")), { timeout: 60_000 }).toBe(true);
    forgot = JSON.parse(readFileSync(dataFile("fg8-forgot.json"), "utf8"));
    expect(forgot, "setup: the live Forget ran").toMatchObject({ status: 200 });
  }
  await fixture.stop();
  rmSync(dataFile("fg8-owe"), { force: true });
  await fixture.restart();
  await authorize();
  // the boot sweep delivers the owed result: the room's result line appears
  await expect.poll(async () => (await roomRows(group.threadId)).some(isResult), { timeout: 60_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  const room = (await roomRows(group.threadId)).filter(m => !known.has(m.id));
  expect(room.some(isResult), "the sweep's own result line is among the new lines").toBe(true);
  return { earlier, room, worded: room.filter(m => JSON.stringify(m).includes(WORD)).map(m => [m.role, m.kind, String(m.text ?? m.tool?.name ?? "").slice(0, 160)]), forgot };
}

it("OWED-CLEAN (control): with no Forget the owed delivery swept at boot puts the member's words in the room", async () => {
  const { worded, earlier } = await owedCard("clean", false);
  console.info("FENCEG8-OWED-CLEAN", JSON.stringify({ worded, earlier }));
  expect(worded.length, "the room carries the member's words").toBeGreaterThan(0);
}, 300_000);

it("OWED-FORGET: a Forget committed while the card's room delivery was owed: the delivery swept at boot puts no line holding the word in the room", async () => {
  const { worded, forgot, earlier } = await owedCard("forget", true);
  console.info("FENCEG8-OWED-FORGET", JSON.stringify({ worded, forgot, earlier }));
  expect(worded).toEqual([]);
}, 300_000);
