// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-fix-unstick3 (SR13, SWEEP-bricking-1210). A hand-off whose callee turn is refused by the memory check must give its hand-off slot
// back. The refused turn's own turn.completed is dropped at the bus, so the slot's own release never fires; the callee's engine here never confirms
// its close, so the bot stays busy and the idle release (index.ts "coordinationSlots.get(threadId)") never fires either. Four such refusals took all
// four slots (coordination-budget.ts MAX_CONCURRENT_HANDOFFS) and every later hand-off in the workspace was held until restart.
// Real routes: the owner's send, /api/internal/delegate-bot with the asker's own comms token, the real ledger lease refusal (the fixture arms
// onLedgerRefused on the open lease, as handoff-stop-refusal-api.test.ts does).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { MAX_CONCURRENT_HANDOFFS } from "./coordination-budget.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const events = () => existsSync(file("receipts")) ? readFileSync(file("receipts"), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
const ledger = () => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'), path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR, note=value=>fs.appendFileSync(path.join(data,'receipts'),JSON.stringify(value)+String.fromCharCode(10));
    const leases=new Map(), set=Map.prototype.set;
    Map.prototype.set=function(k,v){if(v&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function')set.call(leases,v.identity.dispatchGeneration,v);return set.call(this,k,v);};
    setInterval(()=>{
      const arm=path.join(data,'refuse');if(!fs.existsSync(arm))return;
      const thread=fs.readFileSync(arm,'utf8'), lease=[...leases.values()].reverse().find(l=>l.identity.threadId===thread&&l.state==='open'&&l.providerTurnId);
      if(!lease)return;fs.unlinkSync(arm);lease.onLedgerRefused({state:'checking',reason:'not-built'});note({ev:'refused',thread});
    },10).unref();
    const { BUILT_IN_DRIVERS }=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const { makeLedgerDriver }=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ledger-driver.ts")).href)});
    const driver=makeLedgerDriver(), create=driver.create;
    driver.create=async input=>{
      const instance=await create(input);
      // the engine never confirms it stopped (a child that ignores the kill): the turn stays open in the engine and the bot stays busy
      instance.adapter.interruptTurn=async thread=>{note({ev:'interrupt',thread});return {closeConfirmed:false,reason:'stop-failed'};};
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const cfgFile=path.join(data,'config.json'), cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.instances.receipt={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'ledger')}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("SR13: four hand-offs whose callee turns are refused by the memory check give their slots back; the fifth hand-off starts", async () => {
  onTestFailed(() => { try { console.error(readFileSync(fixture.info.logPath, "utf8").split("\n").slice(-80).join("\n")); } catch { /* no log */ } console.error(JSON.stringify(events())); });
  const make = async (name: string, instanceId: string, at: string) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: at } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  // the asker runs on the verification engine (its turn is held until the test lets it finish); every callee on the ledger engine
  const source = await make("SR13 asker", "verification", model);
  const targets: any[] = [];
  for (let i = 0; i <= MAX_CONCURRENT_HANDOFFS; i++) targets.push(await make(`SR13 callee ${i}`, "receipt", "ledger-1"));
  const working = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
  /** One asker turn that hands work to `to` with its own comms token; the hand-off dispatches once that turn has finished. */
  const delegate = async (to: string, message: string) => {
    const held = `__fixture_hold_authority__ ${message} (asker)`;
    // a refused callee wakes the asker with the hand-off's outcome: that wake turn ends first, or this message would be steered into it
    for (let idle = 0; idle < 3;) { idle = (await working(source.id)) ? 0 : idle + 1; await new Promise(resolve => setTimeout(resolve, 400)); }
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
    const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
    const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
    const sent = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: to, message, depth: 0 }),
    });
    const reply = await sent.text();
    writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
    await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
    return { status: sent.status, reply };
  };
  const started = () => new Set(ledger().filter(line => line.turnId && line.threadId !== source.threadId).map(line => line.threadId as string));
  for (let i = 0; i < MAX_CONCURRENT_HANDOFFS; i++) {
    const before = started();
    const sent = await delegate(targets[i].id, `SR13 task ${i}`);
    expect(sent.status, sent.reply).toBe(200);
    await expect.poll(() => started().size, { timeout: 15_000 }).toBe(before.size + 1);
    const thread = [...started()].find(id => !before.has(id))!;
    writeFileSync(file("refuse"), thread);
    await expect.poll(() => events().filter(e => e.ev === "refused" && e.thread === thread).length, { timeout: 15_000 }).toBe(1);
    // the refusal's close was asked for and did not confirm: the callee's bot stays busy
    await expect.poll(() => events().some(e => e.ev === "interrupt" && e.thread === thread), { timeout: 15_000 }).toBe(true);
  }
  await new Promise(resolve => setTimeout(resolve, 500));
  // the fifth hand-off, to a fresh bot: it starts (a turn reaches its engine) instead of waiting on four slots nobody holds
  const before = started();
  const fifth = await delegate(targets[MAX_CONCURRENT_HANDOFFS].id, "SR13 task 5");
  const reply = fifth.reply;
  expect(reply, "the fifth hand-off is not told other hand-offs are still running").not.toMatch(/Other hand-offs are still running/);
  await expect.poll(() => started().size, { timeout: 15_000, message: `the fifth hand-off reaches its engine (reply ${fifth.status} ${reply.slice(0, 200)})` }).toBe(before.size + 1);
}, 300_000);
