// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.4 SL-K / SL-I through the real server with fake engines: Refresh
// permissions, Switch them too, a limit that offers another engine and
// fails over once, and Codex back on Default. Each test names the owner's
// failure it prevents.
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { writeWhole } from "./testing/whole-file.ts";

const FAKE_CODEX = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-codex-app-server.ts");
// The server is a child process, so the lineage wall-clock budget (TURN_LINEAGE_MS) is live there: on a loaded host a cold first
// turn after a restart runs out of it and resets the session (`lineage-warming`, the designed lineage-cold path), which these
// tests do not claim anything about. The fixture switches the time budget off in the server's own module; the node budget and
// every revocation check stay on. The time budget keeps its own proof (lineage-r3.test.ts). Design: lanes/release104/designs/SL-IK-RESUME.md
const LINEAGE_ALLOWANCE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "memory", "lineage-allowance.ts")).href;
// FAILOVER-BEFORE (fenceg4): a word Forget through the real forgetOne, asked by the test through forget-request.json
const FORGET_ONE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "memory", "forget-one.ts")).href;
const remote = { "x-murage-companion": "1", "x-murage-door-token": "d".repeat(64) };
let fixture: VerificationServer, headers: Record<string, string>, claudeModel: string;
const callLog = () => join(fixture.info.dataDir, "codex-calls.log");
const codexCalls = (method: string) => existsSync(callLog()) ? readFileSync(callLog(), "utf8").split("\n").filter(line => line.endsWith(` ${method}`)).length : 0;
const codexPrompts = () => { try { return JSON.stringify(JSON.parse(readFileSync(join(fixture.info.dataDir, "codex-dump.json"), "utf8")).calls); } catch { return ""; } };

const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> | null = headers) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const lines = async (threadId: string) => (await messages(threadId)).filter(m => m.kind === "activity").map(m => m.tool?.name as string);
const task = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}`)).body.bot.tasks.find((t: any) => t.threadId === threadId);
const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, { timeout: 30000 }).toBe(false);
// H227 (9e86baac67, store.ts displayHostRequestId): a limit offer reaches a client by its display handle only, never its request id, so these
// cases answer it as the app does (src/components/ThreadFollowControls.tsx: requestHandle + limitOptionIndex), and find it again by that handle
const limitAnswer = (card: any, label: string, extra: Record<string, unknown> = {}) => ({ requestHandle: card.requestHandle, limitOptionIndex: card.options.indexOf(label), behavior: "answer", ...extra });
const cardByHandle = async (threadId: string, card: any) => (await messages(threadId)).find(m => m.card?.requestHandle === card.requestHandle)!.card;
// the card's own request id as the server stored it (a display handle is p.<its message id>): REVIEW-FENCEG7-ASTRA-1216 item 4 keeps the
// request-id cases (a shell's skip, a stale client's engine label) beside the handle ones, read fixture-side as a raw client could hold it
const storedRequestId = async (threadId: string, card: any): Promise<string> => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, String(card.requestHandle).slice(2)) as { json: string } | undefined;
    const id = row ? JSON.parse(row.json)?.card?.requestId : undefined;
    expect(typeof id, "setup: the stored card holds its request id").toBe("string");
    return id;
  } finally { db.close(); }
};
const proof = async () => { const secret = await api("GET", "/api/desktop-secret", undefined, null); headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.body.secret }; };

beforeAll(async () => {
  chmodSync(FAKE_CODEX, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.VITEST = 'true';
    (await import(${JSON.stringify(LINEAGE_ALLOWANCE)})).setLineageTimeBudgetForTest(null);
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const v=cfg.instances.verification;
    cfg.instances.limited={...v,displayName:'Limited fixture',environment:{...(v.environment||{}),FAKE_CLAUDE_MODE:'api-error',FAKE_CLAUDE_API_ERROR:'Claude AI usage limit reached|'+(Math.floor(Date.now()/1000)+7200)}};
    cfg.instances.codex={driver:'codex',displayName:'Codex fixture',environment:{FAKE_CODEX_MODE:'resume',FAKE_CODEX_DUMP:path.join(process.env.MURAGE_DATA_DIR,'codex-dump.json'),FAKE_CODEX_CALL_LOG:path.join(process.env.MURAGE_DATA_DIR,'codex-calls.log')},config:{cli:${JSON.stringify(FAKE_CODEX)},fullAuto:true}};
    // the spare is rebuilt on every launch; a hide written into config before a restart (the #3 #9 crash remnant) is kept
    const spareHidden=cfg.instances.spare?.hidden===true;
    cfg.instances.spare={...cfg.instances.codex,displayName:'Spare fixture',environment:{...cfg.instances.codex.environment,FAKE_CODEX_CALL_LOG:path.join(process.env.MURAGE_DATA_DIR,'spare-calls.log')},...(spareHidden?{hidden:true}:{})};
    fs.writeFileSync(file,JSON.stringify(cfg));
    const forgetRequest=path.join(process.env.MURAGE_DATA_DIR,'forget-request.json'),forgetResult=path.join(process.env.MURAGE_DATA_DIR,'forget-result.json');
    setInterval(async()=>{
      if(!fs.existsSync(forgetRequest))return;
      const {words,reach}=JSON.parse(fs.readFileSync(forgetRequest,'utf8'));fs.rmSync(forgetRequest);
      const {forgetOne}=await import(${JSON.stringify(FORGET_ONE)});
      // forgetting words needs the memory core: on for this request only, so the other cases keep their fixture as it was
      process.env.MURAGE_MEMCORE='1';
      let reply;try{const body=await forgetOne(words,reach);reply={status:200,messages:body.messages};}catch(error){reply={status:error.status??500,message:String(error.message)};}finally{delete process.env.MURAGE_MEMCORE;}
      fs.writeFileSync(forgetResult+'.part',JSON.stringify(reply));fs.renameSync(forgetResult+'.part',forgetResult);
    },20).unref();
  ` });
  await proof();
  const engines = (await api("GET", "/api/instances")).body.instances;
  claudeModel = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await fixture?.close(); });

async function bot(selection: Record<string, unknown>) {
  const created = await api("POST", "/api/bots", { name: "SL-IK fixture", modelSelection: selection });
  expect(created.status).toBe(201);
  expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

it("Refresh permissions previews, applies that exact preview, refuses a stale one, and is the desktop's alone", async () => {
  const b = await bot({ instanceId: "verification", model: claudeModel });
  // SC04 / F33 (index.ts, the owner's new-bot level): an owner's new bot starts at Full access while no chief holds an explicit level,
  // so its chats would already be at the level this case raises to. The bot is put at Ask first (a lowering needs no review), so the
  // older chat starts below the bot's defaults as the case needs
  expect((await api("PATCH", `/api/bots/${b.id}`, { settingsScope: "defaults", autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  const chat = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Older chat" })).body.task;
  expect((await task(b.id, chat.threadId)).fullAccess, "setup: the older chat starts below Full access").not.toBe(true);
  expect((await api("PATCH", `/api/bots/${b.id}`, { settingsScope: "defaults", autoApprove: true, acknowledgeLocalAuto: true })).status).toBe(200);
  const path = `/api/bots/${b.id}/tasks/${chat.threadId}/permissions/refresh`;
  const preview = await api("POST", path, {});
  expect(preview.status).toBe(200);
  expect(preview.body.level.to).toBe("auto");
  // the bot moves to Full between the preview and the apply: nothing applied
  expect((await raiseLevel(api, b.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true }, { conversations: false })).status).toBe(200);
  const stale = await api("POST", path, { previewId: preview.body.previewId });
  expect(stale).toMatchObject({ status: 409, body: { code: "preview_stale" } });
  expect((await task(b.id, chat.threadId)).fullAccess).not.toBe(true);
  const fresh = await api("POST", path, {});
  expect(fresh.body.level.to).toBe("full");
  const applied = await api("POST", path, { previewId: fresh.body.previewId });
  expect(applied.status).toBe(200);
  expect(applied.body.task).toMatchObject({ autoApprove: true, fullAccess: true });
  for (const [method, route] of [["POST", path], ["POST", `/api/bots/${b.id}/threads/follow-model`], ["PUT", `/api/bots/${b.id}/limit-backup`], ["DELETE", `/api/bots/${b.id}/limit-backup`]] as const) {
    expect((await api(method, route, {}, remote)).status, `${method} ${route} from a companion`).toBe(404);
  }
}, 60000);

it("a chat with no model follows the bot; Switch them too brings a picked chat back", async () => {
  const b = await bot({ instanceId: "verification", model: claudeModel });
  const picked = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Picked" })).body.task;
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${picked.threadId}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" } })).status).toBe(200);
  expect((await task(b.id, b.threadId)).followsBotModel).toBe(true);
  expect((await task(b.id, picked.threadId)).followsBotModel).toBe(false);
  const switched = await api("POST", `/api/bots/${b.id}/threads/follow-model`, { modelSelection: { instanceId: "verification", model: claudeModel },
    chats: [{ threadId: picked.threadId, selection: { instanceId: "codex", model: "gpt-fake-default" } }] });
  expect(switched.body).toMatchObject({ switched: 1, busy: 0 });
  expect((await task(b.id, picked.threadId)).followsBotModel).toBe(true);
}, 60000);

it.each([
  ["another engine, picked in another window", { instanceId: "codex", model: "gpt-fake-default" }],
  ["another model of the same engine", { instanceId: "verification", model: "another-model" }],
])("Switch them too moves nothing when the bot's saved choice is no longer the one on its button: %s", async (_name, now) => {
  const shown = { instanceId: "verification", model: claudeModel }, own = { instanceId: "codex", model: "a-model-of-its-own" };
  const b = await bot(shown), route = `/api/bots/${b.id}/threads/follow-model`;
  const picked = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Picked" })).body.task;
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${picked.threadId}`, { modelSelection: own })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${b.id}`, { modelSelection: now, settingsScope: "defaults" })).status).toBe(200);
  const chats = [{ threadId: picked.threadId, selection: own }];
  const kept = async () => expect(await task(b.id, picked.threadId)).toMatchObject({ followsBotModel: false, modelSelection: own });
  // the same model from another account, and a press that does not say what it showed, are refused as well
  for (const body of [{ modelSelection: shown }, { modelSelection: { ...now, connectionId: "another-account" } }, {}, { modelSelection: "gpt-fake-default" }]) {
    const late = await api("POST", route, { ...body, chats });
    expect(late, JSON.stringify(body)).toMatchObject({ status: 409, body: { code: "stale", error: "This bot's engine changed. Check it and try again.", bot: { id: b.id, modelSelection: now } } });
    await kept();
  }
  // the button says the new choice now, and does it; an effort is not on the button and refuses nothing
  expect((await api("POST", route, { modelSelection: { ...now, effort: "low" }, chats })).body).toMatchObject({ switched: 1, busy: 0 });
  expect((await task(b.id, picked.threadId)).followsBotModel).toBe(true);
}, 60000);

it("a pick and Switch them too sent at once: the chats are moved to what the button said, or not at all", async () => {
  const shown = { instanceId: "verification", model: claudeModel }, next = { instanceId: "codex", model: "gpt-fake-default" };
  for (let round = 0; round < 4; round++) {
    const b = await bot(shown);
    const picked = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Picked" })).body.task;
    expect((await api("PATCH", `/api/bots/${b.id}/tasks/${picked.threadId}`, { modelSelection: { instanceId: "codex", model: "a-model-of-its-own" } })).status).toBe(200);
    const [pick, press] = await Promise.all([api("PATCH", `/api/bots/${b.id}`, { modelSelection: next, settingsScope: "defaults" }), api("POST", `/api/bots/${b.id}/threads/follow-model`, { modelSelection: shown,
      chats: [{ threadId: picked.threadId, selection: { instanceId: "codex", model: "a-model-of-its-own" } }] })]);
    expect(pick.status).toBe(200);
    // written: the answer still holds the choice on the button. Refused: the chat keeps its own.
    if (press.status === 200) expect(press.body.bot.modelSelection).toMatchObject(shown);
    else { expect(press.status).toBe(409); expect((await task(b.id, picked.threadId)).followsBotModel).toBe(false); }
  }
}, 60000);

it("the routine setup preview names the active backup and the chat model after reset", async () => {
  const original = { instanceId: "limited", model: claudeModel };
  const b = await bot(original);
  const path = `/api/bots/${b.id}`;
  const preview = async () => (await api("GET", `${path}?routineSetup=${b.threadId}`)).body;
  const backup = { instanceId: "codex", model: "gpt-fake-default" };
  expect((await api("PUT", path + "/limit-backup", { selection: backup })).status).toBe(200);
  expect(await preview()).not.toHaveProperty("afterReset");
  expect((await api("POST", path + "/messages", { threadId: b.threadId, text: "routine-preview" })).status).toBe(202);
  await expect.poll(() => codexPrompts().includes("routine-preview"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  expect(await preview()).toMatchObject({ setupModel: backup, afterReset: original });
  const next = { instanceId: "verification", model: claudeModel };
  expect((await api("PATCH", path, { settingsScope: "defaults", modelSelection: next })).status).toBe(200);
  expect(await preview()).toMatchObject({ setupModel: backup, afterReset: next });
}, 60000);

it("an engine at its limit before it did anything: the plain line, a card naming what each engine bills, one switch, and the message answered once", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "limit-source-one" })).status).toBe(202);
  try { await expect.poll(async () => (await messages(b.threadId)).some(m => m.card?.tool === "murage_limit_offer"), { timeout: 30000 }).toBe(true); }
  catch (error) { console.log("LIMIT-DEBUG", JSON.stringify((await messages(b.threadId)).map(m => [m.role, m.kind, m.tool?.name, String(m.text ?? "").slice(0, 200), m.error]))); throw error; }
  expect((await lines(b.threadId)).some(line => /is at its limit until about/.test(line))).toBe(true);
  const card = (await messages(b.threadId)).find(m => m.card?.tool === "murage_limit_offer")!.card;
  const index = displayedLimitOptionIndex(card, "codex");
  const label = card.options[index];
  expect(label).toBe(`Account ${index + 1} (your plan)`);
  expect(card.options).toContain("Wait");
  await idle(b.id);
  // a companion without owner proof cannot pick an engine for the owner
  expect(card.requestId, "the offer reaches the client by its handle only").toBeUndefined();
  expect((await api("POST", `/api/threads/${b.threadId}/respond`, limitAnswer(card, label), remote)).status).not.toBe(200);
  // a bot's shell on loopback cannot dismiss the owner's card either: decline (or Wait) is not a way around the owner-only rule
  const requestId = await storedRequestId(b.threadId, card);
  for (const route of [`/api/threads/${b.threadId}/respond`, `/api/bots/${b.id}/respond`]) {
    expect((await api("POST", route, { threadId: b.threadId, requestHandle: card.requestHandle, action: "deny" }, null)).status, `deny from a shell on ${route}`).toBe(403);
    expect((await api("POST", route, { threadId: b.threadId, ...limitAnswer(card, "Wait") }, null)).status, `Wait from a shell on ${route}`).toBe(403);
    // the request-id forms, as before H227: deny and skip from a shell are refused too (index.ts limitCard && !mayApprove)
    expect((await api("POST", route, { threadId: b.threadId, requestId, behavior: "deny" }, null)).status, `deny by request id from a shell on ${route}`).toBe(403);
    expect((await api("POST", route, { threadId: b.threadId, requestId, behavior: "skip" }, null)).status, `skip from a shell on ${route}`).toBe(403);
  }
  expect((await cardByHandle(b.threadId, card)).dismissed, "the card is still open").not.toBe(true);
  const turnsBefore = codexCalls("turn/start");
  const answer = await api("POST", `/api/threads/${b.threadId}/respond`, limitAnswer(card, label, { limitNextTime: true }));
  expect(answer).toMatchObject({ status: 200, body: { outcome: "switched" } });
  const again = await api("POST", `/api/threads/${b.threadId}/respond`, limitAnswer(card, label));
  expect(again).toMatchObject({ status: 409, body: { code: "already_settled" } });
  await expect.poll(() => codexPrompts().includes("limit-source-one"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  expect((await lines(b.threadId)).some(line => /This engine hit its limit; Account 2 took over until it resets/.test(line))).toBe(true);
  expect(codexCalls("turn/start"), "the double answer resent nothing").toBe(turnsBefore + 1);
  expect((await cardByHandle(b.threadId, card)).subtitle ?? "").not.toContain("send it again");
  expect((await api("GET", `/api/bots/${b.id}`)).body.bot.limitBackup).toMatchObject({ selection: { instanceId: "codex" }, routines: false });
  // with the backup chosen, the next chat fails over by itself, without a card
  const other = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Second" })).body.task;
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: other.threadId, text: "limit-source-two" })).status).toBe(202);
  await expect.poll(() => codexPrompts().includes("limit-source-two"), { timeout: 30000 }).toBe(true);
  expect((await messages(other.threadId)).some(m => m.card?.tool === "murage_limit_offer")).toBe(false);
  // the owner picks a model while on the backup: the failover ends and a restart never brings it back
  await idle(b.id);
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${other.threadId}`, { modelSelection: { instanceId: "verification", model: claudeModel } })).status).toBe(200);
  await fixture.restart(); await proof();
  expect((await task(b.id, other.threadId)).modelSelection).toMatchObject({ instanceId: "verification" });
}, 120000);

it("a Codex chat moved to Default starts its session fresh once, and never again on the next Default turn or after a restart", async () => {
  const b = await bot({ instanceId: "codex", model: "gpt-fake-default", effort: "high" });
  const send = async (text: string) => { expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text })).status).toBe(202); await expect.poll(() => codexPrompts().includes(text), { timeout: 30000 }).toBe(true); await idle(b.id); };
  await send("effort-high-one");
  const startsAfterHigh = codexCalls("thread/start");
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${b.threadId}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" } })).status).toBe(200);
  await send("effort-default-one");
  expect(codexCalls("thread/start")).toBe(startsAfterHigh + 1);
  expect((await lines(b.threadId)).filter(line => line === "Codex is back on Default for this chat")).toHaveLength(1);
  await send("effort-default-two");
  await fixture.restart(); await proof();
  await send("effort-default-three");
  expect(codexCalls("thread/start")).toBe(startsAfterHigh + 1);
  expect((await lines(b.threadId)).filter(line => line === "Codex is back on Default for this chat")).toHaveLength(1);
}, 120000);

it("a Codex chat from before 1.0.4 (a session with no effort on record) starts fresh once when Default is chosen", async () => {
  const b = await bot({ instanceId: "codex", model: "gpt-fake-default", effort: "high" });
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "pre-upgrade-one" })).status).toBe(202);
  await expect.poll(() => codexPrompts().includes("pre-upgrade-one"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  // the 1.0.3 record: a session cursor and no effortSent
  await fixture.stop();
  const file = join(fixture.info.dataDir, "bots.json");
  const rows = JSON.parse(readFileSync(file, "utf8"));
  const row = rows.find((candidate: any) => candidate.id === b.id);
  for (const record of row.tasks) delete record.effortSent;
  expect(row.tasks.find((t: any) => t.threadId === b.threadId).resumeCursors.codex).toBeTruthy();
  writeFileSync(file, JSON.stringify(rows));
  await fixture.restart(); await proof();
  const starts = codexCalls("thread/start");
  expect((await api("PATCH", `/api/bots/${b.id}/tasks/${b.threadId}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" } })).status).toBe(200);
  for (const text of ["pre-upgrade-default-one", "pre-upgrade-default-two"]) {
    expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text })).status).toBe(202);
    await expect.poll(() => codexPrompts().includes(text), { timeout: 30000 }).toBe(true);
    await idle(b.id);
  }
  expect(codexCalls("thread/start")).toBe(starts + 1);
  expect((await lines(b.threadId)).filter(line => line === "Codex is back on Default for this chat")).toHaveLength(1);
}, 120000);

// U22 G20: the one limit-backup gate (designs/U22-HIDDEN-BACKUP-CHOKEPOINT.md); the site-by-site placement is in limit-backup-gate.test.ts.
const spareCalls = () => { const file = join(fixture.info.dataDir, "spare-calls.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(line => line.endsWith(" turn/start")).length : 0; };
const spare = { instanceId: "spare", model: "gpt-fake-default" };
const hide = async (hidden: boolean) => expect((await api("PATCH", "/api/instances/spare", { hidden })).status).toBe(200);

it("#1 the backup PUT refuses a hidden or removed engine with its reason, and still saves a usable one", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  await hide(true);
  const hidden = await api("PUT", `/api/bots/${b.id}/limit-backup`, { selection: spare });
  expect(hidden).toMatchObject({ status: 409, body: { code: "hidden" } });
  expect(hidden.body.error).toContain("is hidden in Settings");
  expect((await api("GET", `/api/bots/${b.id}`)).body.bot.limitBackup).toBeFalsy();
  expect(await api("PUT", `/api/bots/${b.id}/limit-backup`, { selection: { instanceId: "nobody", model: "x" } })).toMatchObject({ status: 409, body: { code: "removed" } });
  // #13: the picker's list never shows the hidden engine
  expect((await api("GET", "/api/instances")).body.instances.some((engine: any) => engine.instanceId === "spare")).toBe(false);
  await hide(false);
  expect((await api("PUT", `/api/bots/${b.id}/limit-backup`, { selection: spare })).status).toBe(200);
  expect((await api("GET", `/api/bots/${b.id}`)).body.bot.limitBackup).toMatchObject({ selection: { instanceId: "spare" } });
  expect((await api("DELETE", `/api/bots/${b.id}/limit-backup`)).status).toBe(200);
}, 60000);

it("#2 an engine the card offered, hidden after the card was posted, is refused at the answer with its reason; the card stays open, nothing saved", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "u22-hidden-after-card" })).status).toBe(202);
  await expect.poll(async () => (await messages(b.threadId)).some(m => m.card?.tool === "murage_limit_offer"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  const card = (await messages(b.threadId)).find(m => m.card?.tool === "murage_limit_offer")!.card;
  const label = card.options[displayedLimitOptionIndex(card, "spare")];
  const turnsBefore = spareCalls();
  await hide(true);
  try {
    const refused = await api("POST", `/api/threads/${b.threadId}/respond`, limitAnswer(card, label, { limitNextTime: true }));
    expect(refused).toMatchObject({ status: 409, body: { code: "hidden" } });
    expect(refused.body.error).toContain("Codex is hidden in Settings");
    expect((await cardByHandle(b.threadId, card)).answered).toBeFalsy();
    expect((await api("GET", `/api/bots/${b.id}`)).body.bot.limitBackup).toBeFalsy();
    await idle(b.id);
    expect(spareCalls(), "the hidden engine never started").toBe(turnsBefore);
  } finally { await hide(false); }
}, 60000);

it("#3 #9 a saved backup hidden behind the hide check (a stale save, a crash remnant) never takes over, and the chat says why", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  // the source turn runs before any backup is saved (it gets the card, not a failover); the crash remnant row is written below
  const resumed = (await api("POST", `/api/bots/${b.id}/tasks`, { title: "Pending at the crash" })).body.task;
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: resumed.threadId, text: "u22-pending-source" })).status).toBe(202);
  await expect.poll(async () => (await messages(resumed.threadId)).some(m => m.card?.tool === "murage_limit_offer"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  expect((await api("PUT", `/api/bots/${b.id}/limit-backup`, { selection: spare })).status).toBe(200);
  const source = (await messages(resumed.threadId)).find(m => m.role === "user" && m.text === "u22-pending-source");
  await fixture.stop();
  // the engine is hidden in config directly (the hide route would refuse while a bot keeps it), and a pending failover onto it waits
  const configFile = join(fixture.info.dataDir, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.instances.spare.hidden = true;
  writeFileSync(configFile, JSON.stringify(config));
  const now = Date.now();
  const row = { rowId: "u22-row-pending", state: "pending", botId: b.id, threadId: resumed.threadId, from: { instanceId: "limited", model: claudeModel }, was: "following", to: spare,
    resetsAt: now + 3_600_000, at: now, sourceMessageId: source.id, resendSendId: "u".repeat(32), hop: 1, updatedAt: now };
  writeFileSync(join(fixture.info.dataDir, "limit-failovers.json"), JSON.stringify([row]));
  const turnsBefore = spareCalls();
  await fixture.restart(); await proof();
  // the restart kept the hide (the fixture rebuilds the spare on launch): the engine really is hidden for recovery
  expect(JSON.parse(readFileSync(configFile, "utf8")).instances.spare.hidden).toBe(true);
  expect((await api("GET", "/api/instances")).body.instances.some((engine: any) => engine.instanceId === "spare")).toBe(false);
  // #9 restart recovery: the row is cancelled, the chat stays where it was, one line, nothing resent
  const rows = JSON.parse(readFileSync(join(fixture.info.dataDir, "limit-failovers.json"), "utf8"));
  expect(rows.find((r: any) => r.rowId === row.rowId).state).toBe("cancelled");
  expect((await task(b.id, resumed.threadId)).modelSelection?.instanceId).not.toBe("spare");
  expect((await lines(resumed.threadId)).filter(line => /Codex is hidden in Settings, so it did not take over/.test(line))).toHaveLength(1);
  // #3 the limit hits with the stale save: no failover, the reason, the plain line, a card without the hidden engine
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "u22-stale-hidden" })).status).toBe(202);
  await expect.poll(async () => (await messages(b.threadId)).some(m => m.card?.tool === "murage_limit_offer"), { timeout: 30000 }).toBe(true);
  const said = await lines(b.threadId);
  const why = said.findIndex(line => /Codex is hidden in Settings, so it did not take over/.test(line));
  expect(why).toBeGreaterThan(-1);
  // the plain line can replace the engine's own limit text in place (putLimitLine), so only presence is claimed, the reason once
  expect(said.findIndex(line => /is at its limit until about/.test(line))).toBeGreaterThan(-1);
  expect(said.filter(line => /Codex is hidden in Settings, so it did not take over/.test(line))).toHaveLength(1);
  const card = (await messages(b.threadId)).find(m => m.card?.tool === "murage_limit_offer")!.card;
  displayedLimitOptionIndex(card, "codex");
  expect(card.limitOffer.choices.map((choice: { selection?: { instanceId: string } }) => choice.selection?.instanceId)).not.toContain("spare");
  await idle(b.id);
  expect(spareCalls(), "the hidden backup never started").toBe(turnsBefore);
  // #2 a stale client answering with the hidden engine: the card does not offer it, so a stale client's choice past the card's options
  // (H227: a choice is the option's position) names no card engine and is refused: nothing starts, nothing is saved, the chat stays off the
  // hidden engine (an offered engine hidden later is refused with its reason by answerLimitCard's gate; limit-backup-gate.test.ts covers that site)
  const stale = await api("POST", `/api/threads/${b.threadId}/respond`, { requestHandle: card.requestHandle, limitOptionIndex: card.options.length, behavior: "answer", limitNextTime: true });
  expect(stale).toMatchObject({ status: 409, body: { error: "This choice is no longer available." } });
  // and the request-id form a stale client could still hold (the original case, REVIEW-FENCEG7-ASTRA-1216 item 4): the hidden engine's label
  // names no card engine, so it closes the offer without a Wait, a start or a saved choice
  const staleLabel = await api("POST", `/api/threads/${b.threadId}/respond`, { requestId: await storedRequestId(b.threadId, card), behavior: "answer", message: "Spare fixture (your plan)", limitNextTime: true });
  expect(staleLabel.status, JSON.stringify(staleLabel.body)).toBe(200);
  expect(staleLabel.body.outcome).toBe("dismissed");
  await idle(b.id);
  expect(spareCalls(), "the hidden engine never started from the stale answer").toBe(turnsBefore);
  expect((await task(b.id, b.threadId))?.modelSelection?.instanceId).not.toBe("spare");
  expect((await api("GET", `/api/bots/${b.id}`)).body.bot.modelSelection.instanceId).not.toBe("spare");
}, 120000);

// MAIN RULING: a proven owner's No limits non-wipe backup selection RUNS;
// it must not inherit Ask mode's expectation of an engine-choice card.
it("No limits answers on a usable backup without posting a non-wipe permission card", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  expect((await raiseLevel(api, b.id, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true })).status).toBe(200);
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "no-limits-backup-source" })).status).toBe(202);
  await expect.poll(() => codexPrompts().includes("no-limits-backup-source"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  expect((await messages(b.threadId)).some(message => message.card?.tool === "murage_limit_offer")).toBe(false);
}, 120000);


// MAIN RULING: a non-wipe Ask card must RUN if its owner raises the chat
// to No limits. Accepting the card as Wait would lose the requested work.
it("raising an open backup card to No limits runs a usable engine", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "raised-no-limits-backup-source" })).status).toBe(202);
  await expect.poll(async () => (await messages(b.threadId)).some(message => message.card?.tool === "murage_limit_offer" && !message.card.answered), { timeout: 30000 }).toBe(true);
  await fixture.restart(); await proof();
  expect((await messages(b.threadId)).some(message => message.card?.tool === "murage_limit_offer" && !message.card.answered)).toBe(true);
  expect((await raiseLevel(api, b.id, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true })).status).toBe(200);
  await expect.poll(() => codexPrompts().includes("raised-no-limits-backup-source"), { timeout: 30000 }).toBe(true);
  await idle(b.id);
  expect((await messages(b.threadId)).some(message => message.card?.tool === "murage_limit_offer" && !message.card.answered)).toBe(false);
}, 120000);

// FAILOVER-BEFORE (fenceg4, landed by cl-fenceg7 once the limit cases answer by handle; last in the file: its word Forget turns the
// memory core switch on for that request only, and a restart of this fixture after it would boot with the switch off over the core's data; Astra High "sign-in and failover recreate an engine-bound copy", the failover half of fenceg2's SIGNIN-BEFORE).
// Owners: the witness and the acceptance check (index.ts resendFailover, G1 at acceptance) = MC63; the Forget transaction = q1025-memraw-forget.
// A word Forget commits while the limit card waits; the owner then picks the backup. The failover never accepts the recorded line: no resend
// row (a row would store the words before any drain check), no backup turn, no words in its prompt. Mutant: failover (the check at acceptance
// and its guard dropped, the drain checks kept). Made-up words only.
it("FAILOVER-BEFORE a line a word Forget recorded before the owner picked the backup is never resent: no resend row, no backup turn", async () => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  const words = "quillon marrows", said = `Stack ${words} by the kiln`, sendId = "fixture-failover-before-send";
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: said, sendId })).status).toBe(202);
  await expect.poll(async () => (await messages(b.threadId)).some(m => m.card?.tool === "murage_limit_offer"), { timeout: 30000 }).toBe(true);
  const card = (await messages(b.threadId)).find(m => m.card?.tool === "murage_limit_offer")!.card;
  const label = card.options[displayedLimitOptionIndex(card, "codex")];
  await idle(b.id);
  const at = (name: string) => join(fixture.info.dataDir, name);
  rmSync(at("forget-result.json"), { force: true });
  writeWhole(at("forget-request.json"), JSON.stringify({ words: [words], reach: { botId: b.id, threadId: b.threadId } }));
  await expect.poll(() => existsSync(at("forget-result.json")), { timeout: 60000 }).toBe(true);
  const forgot = JSON.parse(readFileSync(at("forget-result.json"), "utf8"));
  expect(forgot.status, JSON.stringify(forgot)).toBe(200);
  const turnsBefore = codexCalls("turn/start");
  // cl-fenceg8 (REVIEW-FENCEG7-ASTRA-1216 item 3): the answer says what happened. No "switched", no failover line announced and taken back,
  // and the chat stays on the engine it was on
  const picked = await api("POST", `/api/threads/${b.threadId}/respond`, limitAnswer(card, label));
  await new Promise(resolve => setTimeout(resolve, 3000));
  const failoverLines = (await lines(b.threadId)).filter(line => /took over until it resets/.test(line ?? "")); // limit-continuation.ts failoverLine
  expect({ picked: [picked.status, picked.body?.outcome ?? null, picked.body?.error ?? null], failoverLines, selection: (await task(b.id, b.threadId))?.modelSelection?.instanceId ?? "limited" })
    .toEqual({ picked: [409, null, "This choice is no longer available."], failoverLines: [], selection: "limited" });
  await idle(b.id);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  let rows: Array<{ send_id: string; status: string; text: string | null; prompt: string | null }>;
  try { rows = db.prepare("SELECT send_id,status,text,prompt FROM owner_sends WHERE thread_id=? ORDER BY seq").all(b.threadId) as typeof rows; } finally { db.close(); }
  expect({ resendRows: rows.filter(row => row.send_id !== sendId).map(row => [row.status, row.text]), worded: rows.filter(row => row.send_id !== sendId && `${row.text ?? ""}${row.prompt ?? ""}`.includes(words)).length,
    turns: codexCalls("turn/start") - turnsBefore, prompt: codexPrompts().includes("by the kiln") })
    .toEqual({ resendRows: [], worded: 0, turns: 0, prompt: false });
}, 120000);

it.each([{ behavior: "deny" }, { message: "Wait" }, { action: "deny" }])("a conflicting limit answer %j cannot switch the payer", async conflict => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  const { threadId } = b;
  const text = "Describe the harbour";
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId, text })).status).toBe(202);
  const offer = async () => (await messages(threadId)).find(m => m.card?.tool === "murage_limit_offer")?.card;
  await expect.poll(offer, { timeout: 30000 }).toBeDefined();
  await idle(b.id);
  const card = await offer();
  const respond = (answer: unknown) => api("POST", `/api/threads/${threadId}/respond`, answer);
  const selection = card.options[displayedLimitOptionIndex(card, "codex")];
  const result = await respond(limitAnswer(card, selection, conflict));
  expect(result.status).toBe(400);
  expect((await offer()).answered).toBeFalsy();
  const replies = await Promise.all([respond(limitAnswer(card, "Wait")), respond(limitAnswer(card, "Wait"))]);
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await offer()).answered).toBe("Wait");
  expect((await messages(threadId)).filter(m => m.role === "user").map(m => m.text)).toEqual([text]);
  expect((await task(b.id, threadId)).modelSelection?.instanceId).not.toBe("codex");
}, 60000);

it.each(["dismiss", "free text", "Stop", "Stop everything", "Wait"])("the receipt distinguishes %s from a live Wait", async action => {
  const b = await bot({ instanceId: "limited", model: claudeModel });
  const { threadId } = b;
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId, text: "One question" })).status).toBe(202);
  const offer = async () => (await messages(threadId)).find(m => m.card?.tool === "murage_limit_offer")?.card;
  await expect.poll(offer, { timeout: 30000 }).toBeDefined();
  await idle(b.id);
  const card = await offer();
  if (action.startsWith("Stop")) {
    const stopped = await api("POST", `/api/bots/${b.id}/interrupt`, action === "Stop" ? { threadId } : { all: true });
    expect(stopped.status).toBe(200);
  }
  const answer = action === "dismiss" || action === "free text"
    ? { requestId: await storedRequestId(threadId, card), behavior: action === "dismiss" ? "deny" : "answer", message: "Other" }
    : limitAnswer(card, "Wait");
  const result = await api("POST", `/api/threads/${threadId}/respond`, answer);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const receipt = db.prepare("SELECT delivery, answer FROM approval_records WHERE thread_id=? AND chat_message_id=?").get(threadId, card.requestHandle.slice(2));
    const choice = receipt?.answer && JSON.parse(JSON.parse(String(receipt.answer)).message).choice;
    expect(receipt?.delivery === "accepted" && choice === "Wait").toBe(action === "Wait");
  } finally { db.close(); }
  if (!action.startsWith("Stop")) expect(result.status).toBe(200);
  expect(Boolean((await offer()).dismissed)).toBe(action !== "Wait");
  if (!action.startsWith("Stop")) expect(result.body.outcome).toBe(action === "Wait" ? "wait" : "dismissed");
}, 60000);
