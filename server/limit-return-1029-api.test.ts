// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// #9310: a proven model can take back a chat. A queued routine keeps its own deadline, even after restart.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CLAUDE_OWNER_ROUTING_NAMES, claudeTableFor } from "./drivers/claude.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const SRC = { instanceId: "src-r", model: "ask-1" }, BACKUP = { instanceId: "bk-r", model: "ask-1" };
type Engine = "native" | "src" | "bk" | "plan" | "grok";
const dirOf = (engine: Engine) => join(fixture.info.dataDir, engine);
/** One row per turn this engine was handed. */
const turnsOf = (engine: Engine): any[] => { try { return readFileSync(join(dirOf(engine), "dump.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
const ran = (engine: Engine, words: string) => turnsOf(engine).filter(turn => String(turn.text).includes(words)).length;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const settle = (ms = 1500) => new Promise(resolve => setTimeout(resolve, ms));
const chatModel = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}/tasks`)).body.tasks.find((task: any) => task.threadId === threadId)?.modelSelection ?? null;
/** The engine's own sign-in, in the file its CLI keeps it in. */
const loginOf = (engine: "bk" | "native", login: "work" | "personal" | "metered" | "unreadable" | "signed out") => {
  const file = join(dirOf(engine), engine === "bk" ? ".claude.json" : "auth.json"), who = login === "metered" ? "work" : login;
  const claims = Buffer.from(JSON.stringify({ email: `${who}@example.invalid`, "https://api.openai.com/auth": { chatgpt_account_id: who, chatgpt_plan_type: "plus" } })).toString("base64url");
  if (login === "signed out") rmSync(file, { force: true });
  else writeFileSync(file, login === "unreadable" ? "{" : JSON.stringify(engine === "bk" ? { oauthAccount: { accountUuid: who, organizationUuid: "org" }, ...(login === "metered" ? { primaryApiKey: "fixture" } : {}) }
    : { auth_mode: login === "metered" ? "apikey" : "chatgpt", OPENAI_API_KEY: login === "metered" ? "fixture" : null, tokens: { access_token: "fixture", id_token: `e30.${claims}.e30`, account_id: who } }));
};
let sends = 0;
const send = async (botId: string, threadId: string, text: string) => expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId: `limit-return-${++sends}-${Date.now()}-padding` })).status).toBeLessThan(300);
const newChat = async (botId: string, model: unknown = SRC) => {
  const made = await api("POST", `/api/bots/${botId}/tasks`, { title: "Second chat" });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const threadId = (made.body.task ?? made.body).threadId as string;
  if (model !== SRC) expect((await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: model })).status).toBe(200);
  return threadId;
};
async function newBot(name: string, routines: boolean) {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: SRC })).body.bot as { id: string; threadId: string };
  const saved = await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: BACKUP, routines });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return bot;
}
async function movedToBackup(name: string, routines = false) {
  const bot = await newBot(name, routines);
  writeFileSync(join(dirOf("src"), "limit"), "");
  await send(bot.id, bot.threadId, `limit for ${name}`);
  await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").includes("took over until it resets")), { timeout: 30000 }).toBe(true);
  await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
  await settle();
  expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
  return bot;
}
const newRoutine = async (botId: string, words: string) => (await api("POST", "/api/routines", { botId, name: words, prompt: words, schedule: { type: "once", at: Date.now() + 86_400_000 } })).body.routine as { id: string };
const start = async (routineId: string) => expect((await api("POST", `/api/routines/${routineId}/run`, {})).status).toBe(201);
const runOf = async (routineId: string) => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.routineId === routineId);

describe.skipIf(process.platform === "win32")("1.0.29 #9310: after a usage limit, chats recover per model and queued runs wait for reset", () => {
  let cases = 0;
  const launch = async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');const dataDir=process.env.MURAGE_DATA_DIR;
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ask-driver.ts")).href)});
      const { LimitStateStore } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/limit-state.ts")).href)});
      const answer = LimitStateStore.prototype.answered;
      LimitStateStore.prototype.answered = function(...args) {
        const saved = answer.apply(this, args);
        const cut = path.join(dataDir, "cut-after-answer");
        if (saved && fs.existsSync(cut)) { fs.unlinkSync(cut); process.exit(71); }
        return saved;
      };
      const now = Date.now;
      let offset = 0;
      Date.now = () => now() + offset;
      process.on("message", data => { if (data?.type === "advance") { offset = data.ms; fs.writeFileSync(path.join(dataDir, "clock"), String(offset)); } });
      process.parentPort = {
        on: (_, listener) => process.on("message", data => listener({ data })),
        postMessage: message => { if (message?.type === "murage:desktop-secret") fs.writeFileSync(path.join(dataDir, "surface"), message.secret, { mode: 0o600 }); },
      };
      const realFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => String(input?.url ?? input).includes("codex/models")
        ? Promise.resolve(Response.json({ models: [{ slug: "gpt-5.5", display_name: "Plan model", visibility: "list" }] }))
        : String(input?.url ?? input).includes("api.x.ai/v1/models")
          ? Promise.resolve(Response.json({ data: [{ id: "grok-4" }] }))
          : realFetch(input, init);
      // The folder's settings change once the words left the queue, or as the engine is handed them.
      const swapSettings = at => {
        const next = path.join(dataDir, "bk", "settings at " + at);
        if (!fs.existsSync(next)) return;
        const { file, text } = JSON.parse(fs.readFileSync(next, "utf8"));
        fs.unlinkSync(next);
        fs.writeFileSync(file, text);
      };
      const { SendStore } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/send-store.ts")).href)});
      for (const name of ["markDispatched", "markDispatchedMany"]) {
        const mark = SendStore.prototype[name];
        SendStore.prototype[name] = function(...args) { const done = mark.apply(this, args); swapSettings("drain"); return done; };
      }
      // The reset passes just as Murage runs a limited message again on the backup.
      const again = SendStore.prototype.startFromLine;
      SendStore.prototype.startFromLine = function(...args) {
        const done = again.apply(this, args), cut = path.join(dataDir, "reset at resend");
        if (fs.existsSync(cut)) { fs.unlinkSync(cut); offset = 3_601_000; }
        return done;
      };
      const plan = makeAskDriver("codex"), createPlan = plan.create;
      plan.create = async input => {
        const made = await createPlan(input), { sendTurn, onEvent } = made.adapter;
        if (input.instanceId === "native-r") return made;
        made.adapter.sendTurn = turn => {
          fs.appendFileSync(path.join(dataDir, "revisions"), turn.providerRoute.revision + "\\n");
          return sendTurn(turn);
        };
        made.adapter.onEvent = listener => onEvent((event, source) => listener(event.stopReason === "usage limit reached"
          ? { ...event, stopReason: "usage limit reached, retry after " + (input.environment.FAKE_ASK_DIR.endsWith("grok") ? 300 : 600) } : event, source));
        return made;
      };
      BUILT_IN_DRIVERS.push(plan);
      const driver = makeAskDriver(); const create = driver.create;
      driver.models.options.push({ id: 'ask-2', label: 'Ask two' });
      driver.create = async (input) => {
        const made = await create(input);
        // The source is a local engine without a provider login.
        made.models.options[0].localPlace = "here";
        made.models.options.push({ id: 'ask-2', label: 'Ask two' });
        return made;
      };
      BUILT_IN_DRIVERS.push(driver);
      // the backup is a plan the owner pays for, so it may take routines too
      const claude = makeAskDriver('claudeAgent'), createClaude = claude.create;
      claude.create = async input => {
        const made = await createClaude(input);
        made.models.options.push({ id: 'flux-auto', label: 'Flux auto' }, { id: 'home-1', label: 'On this computer', localPlace: 'here' });
        const { sendTurn } = made.adapter;
        made.adapter.sendTurn = turn => { swapSettings("write"); return sendTurn(turn); };
        return { ...made, snapshot: async () => ({ state: "available", authenticated: true, billing: "subscription" }) };
      };
      BUILT_IN_DRIVERS.push(claude);
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for (const [id,dir,name,kind] of [['native-r','native','Native engine','codex'],['plan-r','plan','Plan engine','codex'],['grok-r','grok','Grok plan','codex'],['src-r','src','Source engine','fakeAsk'],['bk-r','bk','Backup engine','claudeAgent']]) {
        fs.mkdirSync(path.join(dataDir,dir),{recursive:true});
        cfg.instances[id]={driver:kind,displayName:name,environment:{FAKE_ASK_DIR:path.join(dataDir,dir),FAKE_ASK_STEER:'1',FAKE_ASK_TOOLS:'1',CLAUDE_CONFIG_DIR:path.join(dataDir,dir),CODEX_HOME:path.join(dataDir,dir)}};
      }
      cfg.flux={...cfg.flux,apiKey:['sk','flux','fixture0000000000000000000000'].join('-')};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    for (const engine of ["src", "bk", "native"] as const) mkdirSync(dirOf(engine), { recursive: true });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": readFileSync(join(fixture.info.dataDir, "surface"), "utf8") };
    fixture.child.send({ type: "murage:model-signin", entries: [] }); // the desktop reports its sign-ins at every start
  };
  beforeAll(launch, 120000);
  afterAll(async () => { await fixture?.close(); });
  beforeEach(async () => {
    if (++cases % 70 === 0) { await fixture.close(); await launch(); } // a workspace holds at most 100 bots
    for (const engine of ["src", "bk", "native", "plan", "grok"] as const) for (const file of ["hold", "live", "release", "limit"]) rmSync(join(dirOf(engine), file), { force: true });
    rmSync(join(fixture.info.dataDir, "limit-state.json"), { force: true });
    for (const engine of ["bk", "native"] as const) loginOf(engine, "work");
  }, 120000);

  it("the same bot's answer brings its chat back at once, and the next message runs on the owner's engine", async () => {
    const bot = await movedToBackup("Same account");
    const second = await newChat(bot.id);
    await send(bot.id, second, "answers-again-heron");
    await expect.poll(() => ran("src", "answers-again-heron"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => chatModel(bot.id, bot.threadId), { timeout: 20000 }).toBeNull();
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await send(bot.id, bot.threadId, "back-home-heron");
    await expect.poll(() => ran("src", "back-home-heron"), { timeout: 20000 }).toBe(1);
    expect(ran("bk", "back-home-heron")).toBe(0);
  }, 120000);

  it("a chat whose line is still running on the backup finishes it there, then goes back", async () => {
    const bot = await newBot("Busy on the backup", false);
    writeFileSync(join(dirOf("src"), "limit"), "");
    writeFileSync(join(dirOf("bk"), "hold"), "");
    await send(bot.id, bot.threadId, "long-one-egret");
    await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 30000 }).toBe(true);
    await send(bot.id, await newChat(bot.id), "answers-again-egret");
    await expect.poll(() => ran("src", "answers-again-egret"), { timeout: 20000 }).toBe(1);
    await settle();
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
    writeFileSync(join(dirOf("bk"), "release"), "");
    await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.role === "bot" && m.text === "Ask reply").length, { timeout: 20000 }).toBe(1);
    await expect.poll(() => chatModel(bot.id, bot.threadId), { timeout: 20000 }).toBeNull();
  }, 120000);

  it("its routines move to the backup at the limit and go back with the chat", async () => {
    const bot = await movedToBackup("Routines too", true);
    const first = await newRoutine(bot.id, "routine-before-otter");
    await start(first.id);
    await expect.poll(() => ran("bk", "routine-before-otter"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const second = await newChat(bot.id);
    await send(bot.id, second, "answers-again-otter");
    await expect.poll(() => chatModel(bot.id, bot.threadId), { timeout: 20000 }).toBeNull();
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const after = await newRoutine(bot.id, "routine-after-otter");
    await start(after.id);
    await expect.poll(() => ran("src", "routine-after-otter") + ran("bk", "routine-after-otter"), { timeout: 20000 }).toBe(1);
    expect(ran("src", "routine-after-otter")).toBe(1);
  }, 120000);

  it("a routine waiting for the reset stays queued when its bot's engine answers", async () => {
    const bot = await newBot("Waiting routine", false);
    const id = await waitingRoutine(bot.id, "routine-waits-stork");
    const prior = await runOf(id);
    expect(prior.status).toBe("queued");
    await send(bot.id, bot.threadId, "answers-again-stork");
    await expect.poll(() => ran("src", "answers-again-stork"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await runOf(id)).toMatchObject({ status: "queued", limitWait: prior.limitWait });
    expect(turnsOf("src").filter(turn => turn.threadId === prior.threadId)).toHaveLength(1);
    await api("POST", `/api/routine-runs/${prior.id}/cancel`);
  }, 120000);

  it("another bot's answer on the same engine moves neither the chat nor the routines", async () => {
    const bot = await movedToBackup("Other account", true);
    const other = await newBot("Other bot", false);
    await send(other.id, other.threadId, "other-answers-lynx");
    await expect.poll(() => ran("src", "other-answers-lynx"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(other.id), { timeout: 20000 }).toBe(false);
    await settle(2500);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
    const routine = await newRoutine(bot.id, "routine-stays-lynx");
    await start(routine.id);
    await expect.poll(() => ran("src", "routine-stays-lynx") + ran("bk", "routine-stays-lynx"), { timeout: 20000 }).toBe(1);
    expect(ran("bk", "routine-stays-lynx")).toBe(1);
  }, 120000);

  it("another model's answer on the same engine is no proof for this chat", async () => {
    const bot = await movedToBackup("Other model");
    const second = await newChat(bot.id, { instanceId: "src-r", model: "ask-2" });
    await send(bot.id, second, "other-model-ibex");
    await expect.poll(() => ran("src", "other-model-ibex"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await settle(2500);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
  }, 120000);

  async function waitingRoutine(botId: string, words: string, engine: "src" | "plan" = "src") {
    const routine = await newRoutine(botId, words);
    writeFileSync(join(dirOf(engine), "limit"), "");
    await start(routine.id);
    await expect.poll(async () => (await runOf(routine.id))?.attention ?? "", { timeout: 20000 }).toMatch(/limit/i);
    return routine.id;
  }

  it("changing the bot model cannot release the old chat or waiting run", async () => {
    const bot = await movedToBackup("Changed model");
    const id = await waitingRoutine(bot.id, "wait-for-old-model");
    const prior = await runOf(id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", modelSelection: { ...SRC, model: "ask-2" } })).status).toBe(200);
    const second = await newChat(bot.id);
    await send(bot.id, second, "new-model-answer");
    await expect.poll(async () => (await messages(second)).some(m => m.text === "Ask reply")).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const after = await runOf(id);
    expect([await chatModel(bot.id, bot.threadId), after.status, after.limitWait, turnsOf("src").filter(t => t.threadId === prior.threadId).length])
      .toEqual([BACKUP, "queued", prior.limitWait, 1]);
    await api("POST", `/api/routine-runs/${prior.id}/cancel`);
  }, 120000);

  it("an unsent backup refusal still offers a choice after a sibling chat answers", async () => {
    const bot = await newBot("Unsent backup", false);
    writeFileSync(join(dirOf("src"), "limit"), "");
    writeFileSync(join(dirOf("bk"), "hold-unsent"), "");
    await send(bot.id, bot.threadId, "unsent-lark");
    await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 30000 }).toBe(true);
    const second = await newChat(bot.id);
    await send(bot.id, second, "sibling-answer");
    await expect.poll(async () => (await messages(second)).some(m => m.text === "Ask reply")).toBe(true);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
    writeFileSync(join(dirOf("bk"), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await settle();
    const rows = await messages(bot.threadId);
    expect(rows.filter(m => String(m.tool?.name).includes("Your message was not sent to it."))).toHaveLength(1);
    expect(rows.filter(m => m.card?.tool === "murage_limit_offer" || String(m.card?.requestId).startsWith("limit-"))).toHaveLength(1);
    expect(ran("bk", "unsent-lark")).toBe(0);
  }, 120000);

  it("a legacy chat without a refused model waits for the reset", async () => {
    const bot = await movedToBackup("Legacy chat");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      expect(db.prepare("UPDATE limit_failover_rows SET value=json_remove(value, '$.from.model') WHERE json_extract(value, '$.threadId')=?").run(bot.threadId).changes).toBe(1);
    } finally { db.close(); }
    const second = await newChat(bot.id);
    await send(bot.id, second, "legacy-sibling-answer");
    await expect.poll(async () => (await messages(second)).some(m => m.text === "Ask reply")).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
  }, 120000);

  it("an answer that was already on its way when the limit was met is no proof", async () => {
    const bot = await newBot("Early start", false);
    const second = await newChat(bot.id);
    writeFileSync(join(dirOf("src"), "hold"), "");
    await send(bot.id, second, "started-first-crane");
    await expect.poll(() => existsSync(join(dirOf("src"), "live")), { timeout: 20000 }).toBe(true);
    writeFileSync(join(dirOf("src"), "limit"), "");
    await send(bot.id, bot.threadId, "limit-after-crane");
    await expect.poll(() => chatModel(bot.id, bot.threadId), { timeout: 30000 }).toMatchObject(BACKUP);
    writeFileSync(join(dirOf("src"), "release"), "");
    await expect.poll(async () => (await messages(second)).some(m => m.role === "bot" && m.text === "Ask reply"), { timeout: 20000 }).toBe(true);
    await settle(2500);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
  }, 120000);

  const connectionId = "signin-chatgpt";
  const grok = { instanceId: "grok-r", model: "grok-4", connectionId: "signin-grok" };
  const signIn = async (revision: string, grokRevision?: string, accountId = revision, planName = "plus") => {
    const entries: { provider: string; connectionId: string; revision: string; accountId?: string; plan?: string }[] = [{ provider: "chatgpt", connectionId, revision, accountId, plan: planName }];
    if (grokRevision) entries.push({ provider: "supergrok", connectionId: grok.connectionId, revision: grokRevision });
    fixture.child.send({ type: "murage:model-signin", entries: entries.map(entry => ({ ...entry,
      state: "connected", accessToken: entry.revision, expiresAt: Date.now() + 86_400_000 })) });
    for (const entry of entries) {
      const id = entry.connectionId;
      await expect.poll(async () => (await api("GET", "/api/provider-connections")).body.connections.find((c: any) => c.id === id)?.revision).toBe(entry.revision);
      await api("POST", `/api/provider-connections/${id}/refresh`);
      await expect.poll(async () => JSON.stringify((await api("GET", `/api/provider-connections/${id}/catalog`)).body)).toContain(id === connectionId ? "gpt-5.5" : grok.model);
    }
  };

  /** The words the owner sees waiting for a press, with what "Send again" needs. */
  const heldChips = async (threadId: string) => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []).filter((item: any) => item.state === "refused") as any[];

  const signOut = () => fixture.child.send({ type: "murage:model-signin", entries: [] });
  /** What stands between the press on Send and the moment the words could go. `again`: signed out and in with the same account. */
  const CHANGES = ["same", "other", "again", "signed out", "unreadable", "late", "payer"] as const;
  const queue = async (botId: string, threadId: string, text: string) => {
    const sendId = `queued-message-${++sends}-padding`;
    expect(await api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId, noSteer: true })).toMatchObject({ status: 202, body: { queued: true } });
    return sendId;
  };
  const restart = async () => {
    await fixture.restart();
    headers["x-murage-surface-secret"] = readFileSync(join(fixture.info.dataDir, "surface"), "utf8");
  };
  /** Each engine's turns with these words, then the words held for the owner with the reason. */
  const outcome = async (threadId: string, text: string) => [...(["src", "bk", "native", "plan", "grok"] as const).map(engine => ran(engine, text)),
    (await heldChips(threadId)).filter(item => item.text === text).map(item => item.notice)];
  const goesOnceTo = (engine: Engine | null) => [...["src", "bk", "native", "plan", "grok"].map(id => Number(id === engine)), engine ? [] : ["refused"]];
  const startFailed = async (threadId: string) => (await messages(threadId)).some(m => m.tool?.name?.startsWith("error: queued message could not start"));
  const settled = async (botId: string, threadId: string, text: string) => {
    // Words that never settle are judged by the caller's own expectation.
    for (const until = Date.now() + 20000; Date.now() < until && !(await startFailed(threadId)); await settle(100)) {
      const seen = await outcome(threadId, text);
      if ((seen.slice(0, 5) as number[]).some(Boolean) || (seen[5] as unknown[]).length) break;
    }
    await expect.poll(() => busy(botId), { timeout: 20000 }).toBe(false);
    expect(await startFailed(threadId)).toBe(false);
    return outcome(threadId, text);
  };
  /** A chat that met its limit on `from` and has a long turn running on `to`. */
  const longTurnOnBackup = async (from: { engine: Engine; pick: object }, to: { engine: Engine; pick: object }, cwd?: string) => {
    const bot = (await api("POST", "/api/bots", { name: "Waiting chat", modelSelection: from.pick })).body.bot;
    if (cwd) expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { cwd })).status).toBe(200);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: to.pick, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf(from.engine), "limit"), "");
    writeFileSync(join(dirOf(to.engine), "hold"), "");
    await send(bot.id, bot.threadId, "long first turn");
    await expect.poll(() => existsSync(join(dirOf(to.engine), "live")), { timeout: 20000 }).toBe(true);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(to.pick);
    return bot as { id: string; threadId: string };
  };

  // Claude and Codex sign in by themselves, in places Murage cannot all read, and Grok names no account: their words wait for a press, also when
  // nothing seems changed ("other settings": a settings file only the engine knows about). Signing Grok out
  // ends its running turn, so nothing can wait behind it signed out: Grok's "late" is in the next table.
  it.each((["bk", "native", "grok"] as const).flatMap(engine => CHANGES.filter(change => engine !== "grok" || !["unreadable", "payer", "late"].includes(change))
    .concat(engine === "bk" ? ["other settings" as never] : []).flatMap(change => [false, true].map(restarted => [engine, change as string, restarted] as const))))("words waiting on %s (%s, restart %s)", async (engine, change, restarted) => {
    const pick = engine === "grok" ? grok : engine === "bk" ? BACKUP : { instanceId: "native-r", model: "ask-1" };
    const login = async (who: "work" | "personal" | "metered" | "unreadable" | "signed out", revision: string = who) => {
      if (engine !== "grok") loginOf(engine, who);
      else if (who === "signed out") signOut();
      else await signIn("work", revision);
    };
    await login("work");
    // The first engine is signed out by the time the words are typed, so only the backup can take them.
    const first = engine === "bk" ? "native" as const : "bk" as const;
    const bot = await longTurnOnBackup({ engine: first, pick: first === "bk" ? BACKUP : { instanceId: "native-r", model: "ask-1" } }, { engine, pick });
    loginOf(first, "signed out");
    const text = `waiting words ${engine} ${change} ${restarted}`;
    try {
      if (change === "late") await login("signed out");
      await queue(bot.id, bot.threadId, text);
      const change1 = async () => {
        if (change === "other") await login("personal");
        if (change === "again") { await login("signed out"); await login("work", "second"); }
        if (change === "signed out") await login("signed out");
        if (change === "late") await login("work", "second");
        if (change === "unreadable") await login("unreadable");
        if (change === "payer") await login("metered");
        if (change === "other settings") writeFileSync(join(dirOf("bk"), "cowork_settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
      };
      if (restarted) {
        await restart();
        if (change === "same") await login("work");
        else await change1();
        if (engine !== "grok") signOut(); // the desktop always reports its sign-ins, also when there are none
      } else await change1();
      writeFileSync(join(dirOf(engine), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
    } finally { writeFileSync(join(dirOf(engine), "release"), ""); rmSync(join(dirOf("bk"), "cowork_settings.json"), { force: true }); }
  }, 120000);

  it("after a restart held words keep their order and one press on each sends it once", async () => {
    const bot = await longTurnOnBackup({ engine: "native", pick: { instanceId: "native-r", model: "ask-1" } }, { engine: "bk", pick: BACKUP });
    const texts = ["first held words", "second held words"];
    for (const text of texts) await queue(bot.id, bot.threadId, text);
    await restart();
    signOut();
    for (const text of texts) expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
    const chips = await heldChips(bot.threadId);
    expect(chips.map(item => item.text)).toEqual(texts);
    // The second press comes while the first message is still being answered.
    for (const file of ["release", "live"]) rmSync(join(dirOf("bk"), file), { force: true });
    writeFileSync(join(dirOf("bk"), "hold"), "");
    for (const chip of chips) {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: chip.text, sendId: chip.sendId, resend: true, actionId: `limit-return-press-${++sends}`, noSteer: true })).status).toBeLessThan(300);
      await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 20000 }).toBe(true);
    }
    expect(ran("bk", texts[1]!)).toBe(0);
    writeFileSync(join(dirOf("bk"), "release"), "");
    await expect.poll(() => ran("bk", texts[1]!), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await settle();
    const lines = (await messages(bot.threadId)).filter(m => m.role === "user" && texts.includes(m.text)).map(m => m.text);
    expect([lines, ran("bk", texts[1]!), ran("native", texts[0]!)]).toEqual([texts, 1, 0]);
    expect(turnsOf("bk").filter(turn => String(turn.text).endsWith(texts[0]!))).toHaveLength(1);
  }, 120000);

  it("a limited message that Murage runs again after the reset does not go to the engine's own sign-in by itself", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Late backup", modelSelection: { instanceId: "native-r", model: "ask-1" } })).body.bot;
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: BACKUP, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf("native"), "limit"), "");
    writeFileSync(join(fixture.info.dataDir, "reset at resend"), "");
    const text = "limited just before the reset";
    try {
      await send(bot.id, bot.threadId, text);
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "reset at resend")), { timeout: 20000 }).toBe(false);
      await settle(5000);
      // The one run is the attempt that met the limit.
      expect([ran("native", text), ran("bk", text)]).toEqual([1, 0]);
      const rows = await messages(bot.threadId);
      expect(rows.filter(m => m.role === "user").map(m => m.text)).toEqual([text]);
      expect(rows.filter(m => String(m.tool?.name).includes("could not start"))).toHaveLength(1);
    } finally { fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  // The words may go back to the plan only as the account that was signed in when the owner pressed Send.
  it.each([...CHANGES.filter(change => change !== "unreadable").map(change => ["plan", change] as const), ["grok", "same"] as const, ["grok", "late"] as const]
    .flatMap(([engine, change]) => [false, true].map(restarted => [engine, change, restarted] as const)))("at the reset waiting words go back to %s only as they were meant (%s, restart %s)", async (engine, change, restarted) => {
    const pick = engine === "grok" ? grok : { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    await signIn("work", "work");
    const bot = await longTurnOnBackup({ engine, pick }, { engine: "bk", pick: BACKUP });
    const text = `private words at the reset ${engine} ${change} ${restarted}`;
    try {
      // The server has taken the sign-out: words that already left the line would show their failure in the chat, not as held.
      const signedOut = async () => {
        signOut();
        await expect.poll(async () => (await api("GET", "/api/provider-connections")).body.connections.some((c: any) => c.id === pick.connectionId)).toBe(false);
      };
      if (change === "late") await signedOut();
      await queue(bot.id, bot.threadId, text);
      if (restarted) await restart();
      fixture.child.send({ type: "advance", ms: 601_000 });
      const clock = join(fixture.info.dataDir, "clock");
      await expect.poll(() => existsSync(clock) && readFileSync(clock, "utf8")).toBe("601000");
      if (change === "same") { if (restarted) await signIn("work", "work"); }
      else if (change === "again") { signOut(); await signIn("work-again", undefined, "work"); }
      else if (change === "signed out") await signedOut();
      else if (change === "payer") await signIn("work", undefined, "work", "team");
      else await signIn("personal", "personal");
      writeFileSync(join(dirOf("bk"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(change === "same" && engine === "plan" ? engine : null));
      expect(await chatModel(bot.id, bot.threadId)).toBeNull();
    } finally { writeFileSync(join(dirOf("bk"), "release"), ""); fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  // A No limits Claude turn runs with the settings of the chat's folder, and those can name another provider while the login stays the same.
  // Every provider switch in the driver's own table is a row here, so a new one is tested by being added there.
  const SWITCHES = claudeTableFor(CLAUDE_OWNER_ROUTING_NAMES).map(row => row.name).filter(name => name.startsWith("CLAUDE_CODE_USE_"));
  // Claude's own sign-in and Flux on Claude take no waiting words at all: Claude's user settings can also change who pays. A model on this computer
  // takes them unless the folder may send them elsewhere.
  it.each(["harmless", "user settings", "paid later", "paid at Send", "unreadable", "unreadable switch", "CLAUDE_CODE_OAUTH_TOKEN", ...SWITCHES].flatMap(change => [["its own sign-in", change, false], ["its own sign-in", change, true], ["Flux", change, false], ["Flux", change, true], ["a model here", change, false]] as const)
    .filter(([payer, change]) => payer === "Flux" ? ["harmless", "user settings"].includes(change) : payer !== "a model here" || change !== "user settings"))("waiting words go to Claude (%s) only if the chat's folder never sends them to another payer (%s, restart %s)", async (payer, change, restarted) => {
    const folder = mkdtempSync(join(tmpdir(), "waiting-folder-")), file = join(folder, ".claude", "settings.json");
    mkdirSync(join(folder, ".claude"));
    const harmless = JSON.stringify({ env: { EDITOR: "vi" } }), paid = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } });
    writeFileSync(file, harmless);
    const text = `words for the plan ${payer} ${change} ${restarted}`, own = payer === "its own sign-in", model = payer === "Flux" ? "flux-auto" : "home-1";
    try {
      const bot = await (own ? longTurnOnBackup({ engine: "bk", pick: BACKUP }, { engine: "native", pick: { instanceId: "native-r", model: "ask-1" } }, folder)
        : longTurnOnBackup({ engine: "src", pick: SRC }, { engine: "bk", pick: { instanceId: "bk-r", model } }, folder));
      if (change === "paid at Send") writeFileSync(file, paid);
      await queue(bot.id, bot.threadId, text);
      if (restarted) await restart();
      if (own) {
        fixture.child.send({ type: "advance", ms: 3_601_000 });
        await expect.poll(() => readFileSync(join(fixture.info.dataDir, "clock"), "utf8")).toBe("3601000");
      }
      if (change === "user settings") writeFileSync(join(dirOf("bk"), "settings.json"), paid);
      writeFileSync(file, change === "paid later" ? paid : change === "unreadable" ? "{" : change === "unreadable switch" ? JSON.stringify({ env: { [SWITCHES[0]!]: null } })
        : change.startsWith("CLAUDE_") ? JSON.stringify({ env: { [change]: "1" } }) : harmless);
      if (restarted) signOut(); // the desktop's first report
      writeFileSync(join(dirOf(own ? "native" : "bk"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(payer === "a model here" && change === "harmless" ? "bk" : null));
      if (own) expect(await chatModel(bot.id, bot.threadId)).toBeNull();
    } finally { writeFileSync(join(dirOf(own ? "native" : "bk"), "release"), ""); rmSync(join(dirOf("bk"), "settings.json"), { force: true }); fixture.child.send({ type: "advance", ms: 0 }); rmSync(folder, { recursive: true, force: true }); }
  }, 120000);

  it.each(["drain", "write"])("a payer the folder names after the words left the queue does not get them (at the %s)", async at => {
    const folder = mkdtempSync(join(tmpdir(), "waiting-folder-")), file = join(folder, ".claude", "settings.json");
    mkdirSync(join(folder, ".claude"));
    const bot = await longTurnOnBackup({ engine: "src", pick: SRC }, { engine: "bk", pick: { instanceId: "bk-r", model: "home-1" } }, folder);
    const text = "words already on their way " + at;
    await queue(bot.id, bot.threadId, text);
    writeFileSync(join(dirOf("bk"), "settings at " + at), JSON.stringify({ file, text: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }) }));
    writeFileSync(join(dirOf("bk"), "release"), "");
    if (at === "drain") return expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
    // The words are a line of the chat by now: they stay there, with the failure that offers Retry.
    const since = async () => { const all = await messages(bot.threadId); const at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at); };
    await expect.poll(async () => (await since()).filter(m => m.role === "bot").length, { timeout: 20000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect((await since()).map(m => [m.role, m.tool?.name?.split(":")[0] ?? m.text])).toEqual([["user", text], ["bot", "error"]]);
    expect((await outcome(bot.threadId, text)).slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
  }, 120000);

  it("a message typed while the first plan is signed out runs on the usable backup", async () => {
    await signIn("work");
    const bot = await longTurnOnBackup({ engine: "plan", pick: { instanceId: "plan-r", model: "gpt-5.5", connectionId } }, { engine: "src", pick: SRC });
    signOut();
    await expect.poll(async () => (await api("GET", "/api/provider-connections")).body.connections.some((c: any) => c.id === connectionId)).toBe(false);
    const text = "typed on the backup";
    await queue(bot.id, bot.threadId, text);
    writeFileSync(join(dirOf("src"), "release"), "");
    expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo("src"));
  }, 120000);

  // Help sends with noSteer: the words pass through the line even in a free chat, and there they are typed now, not waiting.
  it("a message typed into a free chat runs on a backup whose account cannot be read", async () => {
    const bot = await movedToBackup("Free chat");
    loginOf("bk", "unreadable");
    const text = "typed now on the backup";
    await queue(bot.id, bot.threadId, text);
    expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo("bk"));
    writeFileSync(join(dirOf("bk"), "hold"), "");
    await send(bot.id, bot.threadId, "long turn on the backup");
    await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 20000 }).toBe(true);
    const waits = "waits behind the long turn";
    await queue(bot.id, bot.threadId, waits);
    writeFileSync(join(dirOf("bk"), "release"), "");
    expect(await settled(bot.id, bot.threadId, waits)).toEqual(goesOnceTo(null));
  }, 120000);

  const press = async (botId: string, threadId: string, text: string) => {
    const chip = (await heldChips(threadId)).find(item => item.text === text);
    expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId: chip.sendId, resend: true, actionId: `limit-return-press-${++sends}`, noSteer: true })).status).toBe(202);
  };
  const holdAgain = async (engine: Engine, botId: string, threadId: string) => {
    for (const file of ["release", "live"]) rmSync(join(dirOf(engine), file), { force: true });
    writeFileSync(join(dirOf(engine), "hold"), "");
    await send(botId, threadId, "another long turn");
    await expect.poll(() => existsSync(join(dirOf(engine), "live")), { timeout: 20000 }).toBe(true);
  };

  it.each([["bk", "ask-1"], ["bk", "flux-auto"], ["grok", "grok-4"]] as const)("Send again behind a running answer sends the words once, also when another bot gets a message (%s, %s)", async (engine, model) => {
    await signIn("work", "work");
    const picks = { bk: { instanceId: "bk-r", model: engine === "bk" ? model : "ask-1" }, grok }, elsewhere = engine === "bk" ? "grok" : "bk";
    const bot = await longTurnOnBackup({ engine: "src", pick: SRC }, { engine, pick: picks[engine] });
    const text = `pressed while another bot is busy ${model}`, words = `words for the other bot ${model}`;
    try {
      await queue(bot.id, bot.threadId, text);
      writeFileSync(join(dirOf(engine), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
      await holdAgain(engine, bot.id, bot.threadId);
      await press(bot.id, bot.threadId, text);
      const other = await longTurnOnBackup({ engine: "src", pick: SRC }, { engine: elsewhere, pick: picks[elsewhere] });
      await queue(other.id, other.threadId, words);
      expect(ran(engine, text)).toBe(0);
      writeFileSync(join(dirOf(engine), "release"), "");
      await expect.poll(() => ran(engine, text), { timeout: 20000 }).toBe(1);
      writeFileSync(join(dirOf(elsewhere), "release"), "");
      expect(await settled(other.id, other.threadId, words)).toEqual(goesOnceTo(null));
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      expect((await outcome(bot.threadId, text)).slice(0, 5)).toEqual(goesOnceTo(engine).slice(0, 5));
    } finally { for (const id of [engine, elsewhere] as const) writeFileSync(join(dirOf(id), "release"), ""); }
  }, 120000);

  it("words queued after another account signed in to the first plan do not go back to it by themselves", async () => {
    await signIn("work");
    const bot = await longTurnOnBackup({ engine: "plan", pick: { instanceId: "plan-r", model: "gpt-5.5", connectionId } }, { engine: "src", pick: SRC });
    const text = "queued after the other sign-in";
    try {
      await signIn("personal");
      await queue(bot.id, bot.threadId, text);
      fixture.child.send({ type: "advance", ms: 601_000 });
      await expect.poll(() => readFileSync(join(fixture.info.dataDir, "clock"), "utf8")).toBe("601000");
      writeFileSync(join(dirOf("src"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
    } finally { writeFileSync(join(dirOf("src"), "release"), ""); fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it("words queued behind a message the backup's new account already took go to that account", async () => {
    await signIn("work");
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    const bot = await longTurnOnBackup({ engine: "src", pick: SRC }, { engine: "plan", pick: plan });
    writeFileSync(join(dirOf("plan"), "release"), "");
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    await signIn("personal");
    try {
      await holdAgain("plan", bot.id, bot.threadId);
      const text = "queued behind the new account";
      await queue(bot.id, bot.threadId, text);
      writeFileSync(join(dirOf("plan"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo("plan"));
    } finally { writeFileSync(join(dirOf("plan"), "release"), ""); }
  }, 120000);

  it("a metered model picked on the same engine does not take waiting words", async () => {
    const first = { instanceId: "native-r", model: "ask-1" };
    const bot = (await api("POST", "/api/bots", { name: "Metered pick", modelSelection: SRC })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: first })).status).toBe(200);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: BACKUP, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf("native"), "limit"), "");
    await send(bot.id, bot.threadId, "first message");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const room = (await api("POST", "/api/groups", { name: "Metered room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    writeFileSync(join(dirOf("src"), "hold"), "");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "room question", responderId: bot.id, sendId: `room-question-${++sends}-padding` })).status).toBe(202);
      await expect.poll(() => existsSync(join(dirOf("src"), "live")), { timeout: 20000 }).toBe(true);
      const text = "words for the plan, not for credit";
      await queue(bot.id, bot.threadId, text);
      const picked = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "bk-r", model: "flux-auto" } });
      expect(picked.status, JSON.stringify(picked.body)).toBe(200);
      writeFileSync(join(dirOf("src"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
    } finally { writeFileSync(join(dirOf("src"), "release"), ""); }
  }, 120000);

  it.each(["messages", "send-actions"])("Send again before the reset is for the present account and leaves older words held (%s)", async route => {
    const both = async (who: "work" | "personal") => { loginOf("bk", who); await signIn(who); };
    await both("work");
    const bot = await longTurnOnBackup({ engine: "plan", pick: { instanceId: "plan-r", model: "gpt-5.5", connectionId } }, { engine: "bk", pick: BACKUP });
    const pressed = `pressed again ${route}`, older = `older words ${route}`;
    const sendId = await queue(bot.id, bot.threadId, pressed);
    await both("personal");
    writeFileSync(join(dirOf("bk"), "release"), "");
    expect(await settled(bot.id, bot.threadId, pressed)).toEqual(goesOnceTo(null));
    // Words for the first account wait behind another long turn when the owner presses.
    for (const file of ["release", "live"]) rmSync(join(dirOf("bk"), file), { force: true });
    await both("work");
    writeFileSync(join(dirOf("bk"), "hold"), "");
    await send(bot.id, bot.threadId, "another long turn");
    await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 20000 }).toBe(true);
    await queue(bot.id, bot.threadId, older);
    await both("personal");
    const actionId = `present-account-press-${route}`;
    if (route === "messages") {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: pressed, sendId, resend: true, actionId, noSteer: true })).status).toBe(202);
    } else {
      const receipt = (await api("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendId}`)).body;
      expect(await api("POST", `/api/bots/${bot.id}/send-actions`, { contract: 1, kind: "resend", actionId, replacementSendId: `r-${actionId}`, threadId: bot.threadId, sendId,
        attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false })).toMatchObject({ status: 202 });
    }
    writeFileSync(join(dirOf("bk"), "release"), "");
    await expect.poll(() => ran("bk", pressed), { timeout: 20000 }).toBe(1);
    expect(await settled(bot.id, bot.threadId, older)).toEqual(goesOnceTo(null));
    expect(ran("bk", pressed)).toBe(1);
  }, 120000);

  it.each(["replacement", "revision", "account", "unknown", "after answer", "swap back", "past reset", "same"])("a queued message follows only the original plan after a sibling answer (%s)", async scenario => {
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    await signIn("work", undefined, scenario === "unknown" ? "" : "work");
    const bot = (await api("POST", "/api/bots", { name: "Plan chat", modelSelection: plan })).body.bot;
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: BACKUP, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf("plan"), "limit"), "");
    await send(bot.id, bot.threadId, "first message");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(BACKUP);
    writeFileSync(join(dirOf("bk"), "hold"), "");
    await send(bot.id, bot.threadId, "long backup turn");
    await expect.poll(() => existsSync(join(dirOf("bk"), "live")), { timeout: 20000 }).toBe(true);
    const text = "private queued words " + scenario;
    try {
      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `queued-message-${++sends}-padding`, noSteer: true });
      expect(queued).toMatchObject({ status: 202, body: { queued: true } });
      if (scenario === "replacement" || scenario === "swap back" || scenario === "past reset") await signIn("personal");
      if (scenario === "revision") await signIn("renewed", undefined, "work");
      if (scenario === "account") await signIn("work", undefined, "personal");
      const second = await newChat(bot.id);
      await send(bot.id, second, "sibling answer");
      await expect.poll(async () => (await messages(second)).some(m => m.text === "Ask reply"), { timeout: 20000 }).toBe(true);
      // The reply shows before its turn has ended: only the ended turn is the answer that counts.
      if (scenario === "same" || scenario === "after answer") await expect.poll(() => readFileSync(join(fixture.info.dataDir, "limit-state.json"), "utf8"), { timeout: 20000 }).toContain('"answered"');
      if (scenario === "after answer") await signIn("personal");
      if (scenario === "swap back") await signIn("work");
      if (scenario === "past reset") {
        fixture.child.send({ type: "advance", ms: 601_000 });
        const clock = join(fixture.info.dataDir, "clock");
        await expect.poll(() => readFileSync(clock, "utf8")).toBe("601000");
      }
    } finally { writeFileSync(join(dirOf("bk"), "release"), ""); }
    try {
      await settled(bot.id, bot.threadId, text);
      // Nothing but the same sign-in ends the limit early, and the backup's own sign-in takes no waiting words by itself.
      expect([ran("plan", text), ran("bk", text), (await heldChips(bot.threadId)).map(item => item.text), await chatModel(bot.id, bot.threadId)])
        .toEqual(scenario === "same" ? [1, 0, [], null] : [0, 0, [text], scenario === "past reset" ? null : BACKUP]);
    } finally { if (scenario === "past reset") fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it.each(["replaced, past reset", "replaced", "past reset", "same"])("a message queued on a plan backup runs only on that login (%s)", async scenario => {
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    await signIn("work");
    const bot = (await api("POST", "/api/bots", { name: "Native first", modelSelection: BACKUP })).body.bot;
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: plan, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf("bk"), "limit"), "");
    await send(bot.id, bot.threadId, "first message");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(plan);
    writeFileSync(join(dirOf("plan"), "hold"), "");
    await send(bot.id, bot.threadId, "long backup turn");
    await expect.poll(() => existsSync(join(dirOf("plan"), "live")), { timeout: 20000 }).toBe(true);
    const text = `confidential words (${scenario})`; // no case's words are part of another's
    if (scenario === "replaced") loginOf("bk", "signed out");
    try {
      expect(await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `queued-message-${++sends}-padding`, noSteer: true }))
        .toMatchObject({ status: 202, body: { queued: true } });
      if (scenario.includes("past reset")) fixture.child.send({ type: "advance", ms: 3_601_000 });
      if (scenario.includes("replaced")) await signIn("personal");
      writeFileSync(join(dirOf("plan"), "release"), "");
      await expect.poll(async () => ran("plan", text) + ran("bk", text) + (await heldChips(bot.threadId)).length, { timeout: 20000 }).toBe(1);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      const seen = async () => [ran("plan", text), ran("bk", text), (await heldChips(bot.threadId)).length, (await chatModel(bot.id, bot.threadId))?.instanceId ?? null];
      expect(await seen()).toEqual(scenario === "same" ? [1, 0, 0, "plan-r"] : [0, 0, 1, scenario.includes("past reset") ? null : "plan-r"]);
      if (!scenario.includes("replaced")) return;
      const chip = (await heldChips(bot.threadId))[0];
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: chip.text, sendId: chip.sendId, resend: true, actionId: `limit-return-press-${++sends}` })).status).toBeLessThan(300);
      if (scenario === "replaced") await expect.poll(async () => [ran("plan", text), ran("bk", text), (await chatModel(bot.id, bot.threadId))?.instanceId], { timeout: 20000 }).toEqual([1, 0, "plan-r"]);
      else await expect.poll(async () => [ran("plan", text), ran("bk", text), await chatModel(bot.id, bot.threadId)], { timeout: 20000 }).toEqual([0, 1, null]);
    } finally { writeFileSync(join(dirOf("plan"), "release"), ""); fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it.each(["replacement", "engine"])("words queued while the bot speaks in a room do not go to a replaced plan backup, and the chat goes back at the reset (%s)", async scenario => {
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    await signIn("work");
    const bot = (await api("POST", "/api/bots", { name: "Room speaker", modelSelection: SRC })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: BACKUP })).status).toBe(200);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: plan, routines: false })).status).toBe(200);
    writeFileSync(join(dirOf("bk"), "limit"), "");
    await send(bot.id, bot.threadId, "first message");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await chatModel(bot.id, bot.threadId)).toMatchObject(plan);
    const room = (await api("POST", "/api/groups", { name: "Plan room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    writeFileSync(join(dirOf("src"), "hold"), "");
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "room question", responderId: bot.id, sendId: `room-question-${++sends}-padding` })).status).toBe(202);
      await expect.poll(() => existsSync(join(dirOf("src"), "live")), { timeout: 20000 }).toBe(true);
      const text = "confidential words behind a room " + scenario, other = { instanceId: "native-r", model: "ask-1" };
      expect(await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `queued-message-${++sends}-padding` }))
        .toMatchObject({ status: 202, body: { queued: true } });
      if (scenario === "engine") {
        expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: other })).status).toBe(200);
      } else await signIn("personal");
      fixture.child.send({ type: "advance", ms: 3_601_000 });
      writeFileSync(join(dirOf("src"), "release"), "");
      expect(await settled(bot.id, bot.threadId, text)).toEqual(goesOnceTo(null));
      await expect.poll(() => chatModel(bot.id, bot.threadId)).toEqual(scenario === "engine" ? other : BACKUP);
    } finally { writeFileSync(join(dirOf("src"), "release"), ""); fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it.each(["same", "replacement"])("a card switch keeps the plan that was refused before the choice (%s)", async scenario => {
    await signIn("original");
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    const bot = (await api("POST", "/api/bots", { name: "Limit choice", modelSelection: plan })).body.bot;
    writeFileSync(join(dirOf("plan"), "limit"), "");
    await send(bot.id, bot.threadId, "please switch " + scenario);
    const offer = async () => (await messages(bot.threadId)).find(m => m.card?.tool === "murage_limit_offer")?.card;
    await expect.poll(offer, { timeout: 20000 }).toBeDefined();
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const card = await offer();
    if (scenario === "replacement") await signIn("other");
    const picked = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle,
      limitOptionIndex: displayedLimitOptionIndex(card, BACKUP.instanceId), behavior: "answer" });
    expect(picked).toMatchObject({ status: 200, body: { outcome: "switched" } });
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply"), { timeout: 20000 }).toBe(true);
    const second = await newChat(bot.id);
    await send(bot.id, second, "another answer");
    await expect.poll(async () => (await messages(second)).some(m => m.text === "Ask reply"), { timeout: 20000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect(await chatModel(bot.id, bot.threadId)).toEqual(scenario === "same" ? null : BACKUP);
  }, 120000);

  it.each(["primary", "unchanged", "both"])("a one-time routine retries only on its original sign-ins after two limits (%s)", async scenario => {
    await signIn("work", "backup");
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    const bot = (await api("POST", "/api/bots", { name: "Two plans", modelSelection: plan })).body.bot;
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: grok, routines: true })).status).toBe(200);
    const file = join(fixture.info.dataDir, "revisions");
    writeFileSync(file, "");
    for (const engine of ["plan", "grok"] as const) writeFileSync(join(dirOf(engine), "limit"), "");
    const prompt = "scheduled-kestrel-" + scenario;
    const { id } = (await api("POST", "/api/routines", { botId: bot.id, name: prompt, prompt, schedule: { type: "once", at: Date.now() + 60_000 } })).body.routine;
    fixture.child.send({ type: "advance", ms: 120_000 });
    try {
      await expect.poll(async () => (await runOf(id))?.limitWait?.n, { timeout: 20000 }).toBe(2);
      const prior = await runOf(id);
      expect(prior).toMatchObject({ status: "queued", triggerSource: "schedule", limitWait: { engineKey: "connection:signin-grok", signInRevision: "backup" } });
      const limits = JSON.parse(readFileSync(join(fixture.info.dataDir, "limit-state.json"), "utf8"));
      expect(prior.limitWait.until).toBeLessThan(limits["connection:signin-chatgpt"].resetsAt);
      const primary = scenario === "unchanged" ? "work" : "personal";
      if (scenario !== "unchanged") await signIn(primary, scenario === "both" ? "other" : "backup");
      await send(bot.id, bot.threadId, "another-chat-kestrel");
      await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply")).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      if (scenario === "both") {
        await fixture.restart();
        headers["x-murage-surface-secret"] = readFileSync(join(fixture.info.dataDir, "surface"), "utf8");
        await signIn("personal", "other");
      }
      expect(await runOf(id)).toMatchObject({ status: "queued", limitWait: prior.limitWait });
      fixture.child.send({ type: "advance", ms: prior.limitWait.until - Date.now() + 1 });
      await expect.poll(async () => (await runOf(id)).status, { timeout: 20000 }).toMatch(/^(failed|completed)$/);
      const runs = (await api("GET", "/api/routines")).body.runs.filter((run: any) => run.routineId === id);
      const attempts = (engine: Engine) => turnsOf(engine).filter(turn => turn.threadId === prior.threadId && turn.text.includes(prompt)).length;
      expect([readFileSync(file, "utf8").trim().split("\n"), attempts("plan"), attempts("grok")]).toEqual(
        scenario === "both" ? [["work", "backup", primary], 1, 1]
          : scenario === "primary" ? [["work", "backup", primary, "backup"], 1, 2] : [["work", "backup", primary, "work"], 2, 1]);
      expect(runs.map((run: any) => [run.id, run.status])).toEqual([[prior.id, scenario === "both" ? "failed" : "completed"]]);
      if (scenario === "both") {
        expect(runs[0].error).toContain("the AI service picked for this bot changed");
        await expect.poll(async () => (await messages(bot.threadId)).find(m => m.routineRun?.runId === prior.id)?.routineRun)
          .toMatchObject({ status: "failed", nextStep: expect.stringContaining("run it again from Routines") });
      }
    } finally { fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it("a one-time routine stays on its backup when the first engine answers without a login that can be named", async () => {
    loginOf("bk", "signed out");
    await signIn("first");
    const primary = BACKUP; // The fixture's Claude driver.
    const plan = { instanceId: "plan-r", model: "gpt-5.5", connectionId };
    const bot = (await api("POST", "/api/bots", { name: "Two limits", modelSelection: primary })).body.bot;
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: plan, routines: true })).status).toBe(200);
    for (const engine of ["bk", "plan"] as const) writeFileSync(join(dirOf(engine), "limit"), "");
    const prompt = "scheduled-heron";
    const primaryStart = turnsOf("bk").length;
    const { id } = (await api("POST", "/api/routines", { botId: bot.id, name: prompt, prompt, schedule: { type: "once", at: Date.now() + 60_000 } })).body.routine;
    fixture.child.send({ type: "advance", ms: 120_000 }); // Past the scheduler’s one-minute dispatch spread.
    try {
      await expect.poll(async () => (await runOf(id))?.limitWait?.n, { timeout: 20000 }).toBe(2);
      const prior = await runOf(id);
      expect(prior).toMatchObject({ status: "queued", triggerSource: "schedule", limitWait: { engineKey: "connection:signin-chatgpt", signInRevision: "first" } });
      expect([ran("bk", prompt), ran("plan", prompt)]).toEqual([1, 1]);
      await send(bot.id, bot.threadId, "primary-answers-first");
      await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply")).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
      expect(await runOf(id)).toMatchObject({ status: "queued", limitWait: prior.limitWait });
      fixture.child.send({ type: "advance", ms: prior.limitWait.until - Date.now() + 1 });
      await expect.poll(async () => (await runOf(id)).status, { timeout: 20000 }).toMatch(/^(failed|completed)$/);
      const runs = (await api("GET", "/api/routines")).body.runs.filter((run: any) => run.routineId === id);
      expect(runs.map((run: any) => [run.id, run.status])).toEqual([[prior.id, "completed"]]);
      const attempts = turnsOf("bk").slice(primaryStart);
      expect(attempts.map(turn => turn.threadId)).toEqual([prior.threadId, bot.threadId]);
      expect(ran("plan", prompt)).toBe(2);
    } finally { fixture.child.send({ type: "advance", ms: 0 }); }
  }, 120000);

  it.each(["reset", "unchanged", "answer", "legacy"])("a replacement sign-in cannot take a waiting plan run (%s)", async scenario => {
    const file = join(fixture.info.dataDir, "revisions");
    writeFileSync(file, "");
    await signIn("first");
    const made = await api("POST", "/api/bots", { name: `Plan ${scenario}`, modelSelection: { instanceId: "plan-r", model: "gpt-5.5", connectionId } });
    expect(made.status, made.body.error).toBeLessThan(300);
    const bot = made.body.bot;
    const id = await waitingRoutine(bot.id, `waiting-plan-run-${scenario}`, "plan");
    const prior = await runOf(id);
    expect(prior).toMatchObject({ status: "queued", limitWait: { engineKey: "connection:signin-chatgpt", n: 1 } });
    expect(prior.limitWait.until).toBeGreaterThan(Date.now());
    if (scenario === "legacy") {
      const file = join(fixture.info.dataDir, "events", "routine-runs", id + ".jsonl");
      writeFileSync(file, readFileSync(file, "utf8").replaceAll('"signInRevision":"first",', ""));
      await fixture.restart();
      headers["x-murage-surface-secret"] = readFileSync(join(fixture.info.dataDir, "surface"), "utf8");
      await signIn("first");
      expect((await runOf(id)).limitWait.signInRevision).toBeUndefined();
    } else if (scenario !== "unchanged") await signIn("second");
    const revisions = () => readFileSync(file, "utf8").trim().split("\n");
    if (scenario !== "answer") {
      fixture.child.send({ type: "advance", ms: prior.limitWait.until - Date.now() + 1 });
      try {
        await expect.poll(async () => (await runOf(id)).status, { timeout: 20000 }).toMatch(/^(failed|completed)$/);
        expect([(await runOf(id)).status, revisions()]).toEqual(scenario === "unchanged"
          ? ["completed", ["first", "first"]] : ["failed", ["first"]]);
      } finally { fixture.child.send({ type: "advance", ms: 0 }); }
      return;
    }
    await send(bot.id, bot.threadId, "other-account-answer");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.text === "Ask reply")).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    const after = await runOf(id);
    expect([revisions(), after.status, after.limitWait, turnsOf("plan").filter(turn => turn.threadId === prior.threadId).length, ran("bk", "waiting-plan-run-answer")])
      .toEqual([["first", "second"], "queued", prior.limitWait, 1, 0]);
    await api("POST", `/api/routine-runs/${prior.id}/cancel`);
  }, 120000);

  it("restart restores the chat after a crash at the saved answer but keeps the routine queued until reset", async () => {
    const bot = await movedToBackup("Restart");
    const id = await waitingRoutine(bot.id, "restart-waiting-run");
    const prior = await runOf(id);
    const second = await newChat(bot.id);
    writeFileSync(join(fixture.info.dataDir, "cut-after-answer"), "");
    await send(bot.id, second, "restart-answer");
    await expect.poll(() => fixture.child.exitCode, { timeout: 20000 }).toBe(71);
    writeFileSync(join(dirOf("src"), "hold"), "");
    await fixture.restart();
    headers["x-murage-surface-secret"] = readFileSync(join(fixture.info.dataDir, "surface"), "utf8");
    await expect.poll(() => chatModel(bot.id, bot.threadId), { timeout: 20000 }).toBeNull();
    const waiting = await runOf(id);
    const attempts = () => turnsOf("src").filter(turn => turn.threadId === prior.threadId).length;
    expect([waiting.status, waiting.limitWait, existsSync(join(dirOf("src"), "live")), attempts()])
      .toEqual(["queued", prior.limitWait, false, 1]);
    fixture.child.send({ type: "advance", ms: prior.limitWait.until - Date.now() + 1 });
    await expect.poll(attempts, { timeout: 20000 }).toBe(2);
    expect(existsSync(join(dirOf("src"), "live"))).toBe(true);
    writeFileSync(join(dirOf("src"), "release"), "");
    await expect.poll(async () => [await chatModel(bot.id, bot.threadId), (await runOf(id)).status], { timeout: 20000 }).toEqual([null, "completed"]);
    fixture.child.send({ type: "advance", ms: 0 });
    const run = await runOf(id);
    expect(turnsOf("src").filter(t => t.threadId === run.threadId)).toHaveLength(2);
    expect(turnsOf("bk").filter(t => t.threadId === run.threadId)).toHaveLength(0);
  }, 120000);

});
