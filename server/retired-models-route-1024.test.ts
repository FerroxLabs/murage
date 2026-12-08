// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-retiredmodels through the real server (launchVerificationServer), Astra 43af622364. Owner of both sides: the q1024-retiredmodels lane.
// S9B: an owner turn on an engine at its usage limit gets the limit card (onDirectLimitTurnCompleted -> postLimitOffer -> limitChoicesFor);
// an engine whose own list still defaults to a model Anthropic retired is offered on its replacement, read from the card the server stored.
// S4C: a chat on an applied limit failover whose restore point (`was`) is a retired model on an AI-service connection: the next turn
// restores it, routes it through the connection as the replacement and says so, instead of refusing it as "not listed" or falling back to
// the bot's model (server/index.ts selectedProviderRoute, the resolver's route check and the turn's own route).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const RETIRED = "claude-sonnet-4-5-20250929";
const REPLACEMENT = "claude-sonnet-5-5";
let fixture: VerificationServer, headers: Record<string, string>, claudeModel: string;
const at = (name: string) => join(fixture.info.dataDir, name);
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const proof = async () => {
  const secret = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** Every turn the fixture engines were handed: the model and the provider route's model (instrumentation below). */
const sent = (threadId: string) => existsSync(at("sent.jsonl"))
  ? readFileSync(at("sent.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.threadId === threadId) as Array<{ instance: string; model?: string; routeModel?: string }>
  : [];
/** The limit card as the server stored it (messages.db), choices with their selections; the served page shows labels only. */
const storedLimitCard = (threadId: string) => {
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT json FROM messages WHERE thread_id = ?").all(threadId) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json)).find((message) => message.card?.tool === "murage_limit_offer")?.card;
  } finally { db.close(); }
};
const bot = async (name: string, selection: Record<string, unknown>) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: selection });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
};
const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, { timeout: 30_000 }).toBe(false);

describe.skipIf(process.platform === "win32")("retired Anthropic models on the limit card and on a connection restore (booted server)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const driver=makeLateTerminalDriver(); const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        // retiredLive: an engine whose own (live) list still defaults to a retired model
        if(input.environment.FIXTURE_ROLE==='retiredLive')instance.models={default:${JSON.stringify(RETIRED)},options:[{id:${JSON.stringify(RETIRED)},label:'Old'},{id:${JSON.stringify(REPLACEMENT)},label:'New'}],source:'live'};
        // routed: takes an OpenAI-compatible connection, so its turns carry a provider route
        if(input.environment.FIXTURE_ROLE==='routed'){ instance.driverKind='openai-compat'; instance.adapter.provider='openai-compat';
          const on=instance.adapter.onEvent.bind(instance.adapter); instance.adapter.onEvent=listener=>on((event,source)=>listener({...event,provider:'openai-compat'},source)); }
        const send=instance.adapter.sendTurn.bind(instance.adapter);
        instance.adapter.sendTurn=async(turn,...rest)=>{ fs.appendFileSync(at('sent.jsonl'),JSON.stringify({instance:input.instanceId,threadId:turn.threadId,model:turn.model,routeModel:turn.providerRoute?.model})+'\\n'); return send(turn,...rest); };
        return instance; };
      BUILT_IN_DRIVERS.push(driver);
      const file=at('config.json'); const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const v=cfg.instances.verification;
      cfg.instances.limited={...v,displayName:'Limited fixture',environment:{...(v.environment||{}),FAKE_CLAUDE_MODE:'api-error',FAKE_CLAUDE_API_ERROR:'Claude AI usage limit reached|'+(Math.floor(Date.now()/1000)+7200)}};
      cfg.instances.retiredLive={driver:'fakeLateTerminal',displayName:'Retired list fixture',environment:{FIXTURE_ROLE:'retiredLive'}};
      cfg.instances.routed={driver:'fakeLateTerminal',displayName:'Routed fixture',environment:{FIXTURE_ROLE:'routed'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // S4C: a chat put on an applied failover while the server was down (the plan is written by the test, applied once before boot)
      if(fs.existsSync(at('s4c-plan.json'))){
        const plan=JSON.parse(fs.readFileSync(at('s4c-plan.json'),'utf8')); fs.rmSync(at('s4c-plan.json'));
        const records=JSON.parse(fs.readFileSync(at('bots.json'),'utf8'));
        const task=records.find(row=>row.id===plan.botId).tasks.find(row=>row.threadId===plan.threadId);
        task.modelSelection=plan.to; task.limitFailover=plan.row.rowId;
        fs.writeFileSync(at('bots.json'),JSON.stringify(records));
        fs.writeFileSync(at('limit-failovers.json'),JSON.stringify([plan.row]));
      }
      const originalFetch=globalThis.fetch;
      const row=id=>({id,architecture:{input_modalities:['text'],output_modalities:['text']}});
      globalThis.fetch=(input,init)=>{
        const url=String(input);
        if(url==='https://api.openai.com/v1/models')return Promise.resolve(new Response(JSON.stringify({data:[row('gpt-5-fixture'),row(${JSON.stringify(RETIRED)}),row(${JSON.stringify(REPLACEMENT)})]})));
        if(url.startsWith('https://'))throw new Error('External network disabled in retired-models fixture');
        return originalFetch(input,init);
      };
    ` });
    await proof();
    const engines = (await api("GET", "/api/instances")).body.instances;
    claudeModel = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("S9B: the limit card offers an engine whose own list defaults to a retired model on its replacement, never the retired id", async () => {
    const b = await bot("Limited", { instanceId: "limited", model: claudeModel });
    expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "limit-source" })).status).toBe(202);
    await expect.poll(async () => (await messages(b.threadId)).some((m) => m.card?.tool === "murage_limit_offer"), { timeout: 30_000 }).toBe(true);
    await idle(b.id);
    const choices = storedLimitCard(b.threadId)!.limitOffer.choices as Array<{ label: string; selection: { instanceId: string; model: string } }>;
    const offered = choices.find((choice) => choice.selection.instanceId === "retiredLive");
    expect(offered?.selection.model, JSON.stringify(choices)).toBe(REPLACEMENT);
  }, 120_000);

  it("S4C: a retired restore point on an AI-service connection is restored onto the replacement, routed, and said; never refused or swapped for the bot's model", async () => {
    const created = await api("POST", "/api/provider-connections/mutate", { action: "create", preset: "openai", label: "Retired route fixture", key: "sk-proj-FAKE_RETIRED_ROUTE_KEY" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const connectionId = created.body.connections.find((row: any) => row.label === "Retired route fixture").id as string;
    expect((await api("POST", `/api/provider-connections/${connectionId}/refresh`, {})).status).toBe(200);
    const b = await bot("Routed", { instanceId: "routed", model: "gpt-5-fixture", connectionId });
    await idle(b.id);
    const backup = { instanceId: "routed", model: "gpt-5-fixture", connectionId };
    const was = { instanceId: "routed", model: RETIRED, connectionId };
    const now = Date.now();
    writeFileSync(at("s4c-plan.json"), JSON.stringify({ botId: b.id, threadId: b.threadId, to: backup, row: {
      rowId: "row-retired-route", state: "applied", botId: b.id, threadId: b.threadId, from: was, was, to: backup,
      resetsAt: now - 60_000, at: now - 3_600_000, sourceMessageId: "msg-fixture", resendSendId: "resendroute00000000000000000000", hop: 1, updatedAt: now - 3_600_000, wasChecked: true,
    } }));
    await fixture.restart(); await proof();
    expect(existsSync(at("s4c-plan.json")), "the fixture applied the plan before boot").toBe(false);

    const posted = await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "Count the invoices" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await idle(b.id);
    const turns = sent(b.threadId);
    // soft: a base run reaches every assertion
    expect.soft(turns.map((turn) => [turn.model, turn.routeModel]), "the engine is handed the replacement on the connection route").toContainEqual([REPLACEMENT, REPLACEMENT]);
    expect.soft(JSON.stringify(turns)).not.toContain(RETIRED);
    expect.soft((await messages(b.threadId)).some((m) => m.text === `Anthropic retired ${RETIRED}; this bot now uses ${REPLACEMENT}. Change it in Settings if you prefer another model.`)).toBe(true);
  }, 120_000);
});
