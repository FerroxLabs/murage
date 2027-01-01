// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: bld1023-deleg-pack owns this witness (F2 S4 W14, held side); the Stop-vs-refusal product side it pins is server/index.ts (the ledger lease
// seal reads confirmedStopGenerations) and server/delegations.ts (confirmHandoffStopped); MAIN + MC63 own the JOINT RULING STOP-VS-REFUSAL.
// Real path: the verification server, the real delegate-bot route, the real Stop route and the real ledger lease of the delegated turn (its own onLedgerRefused).
// Only the engine is a fixture: its terminal turn.completed is delivered after the close receipt, like a provider's; the target runs on the fake ledger driver, whose interruptTurn is held until released.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const events = () => existsSync(file("receipts")) ? readFileSync(file("receipts"), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
const nextOwnerDrain = (thread: string) => {
  // A rebuild's turn-specific interrupt can drain after the owner has pressed Stop.
  const count = () => events().filter(e => e.ev === "drained" && e.thread === thread && e.withId === false).length;
  const before = count();
  return () => expect.poll(count, { timeout: 500 }).toBe(before + 1);
};
const sendsTo = (thread: string) => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").split("\n").filter(line => line.includes(thread) && line.includes('"turnId"')).length : 0;
async function settleNextTurn({ id, threadId }: { id: string; threadId: string }) {
  const before = sendsTo(threadId);
  expect((await api("POST", `/api/bots/${id}/messages`, { text: "Next request", threadId })).status).toBe(202);
  await expect.poll(() => sendsTo(threadId), { timeout: 15_000 }).toBe(before + 1);
  const drained = nextOwnerDrain(threadId);
  expect((await api("POST", `/api/bots/${id}/interrupt`, { threadId })).status).toBe(200);
  await drained();
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy, { timeout: 15_000 }).toBe(false);
}
const chipName = async (threadId: string, taskId: string): Promise<string | undefined> =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).find((m) => m.id === `ho-chip-${taskId}`)?.tool?.name;
/** The refusal row(s) of a thread: the late-refusal card (error, submission_refused) or its D7 resend row. */
const isRefusalRow = (m: any): boolean => m.kind === "activity" && (m.memoryNote === "resend" || (m.tool?.ok === false && /submission_refused/.test(m.tool?.errorDetails ?? "")));
const refusalRows = async (threadId: string): Promise<number> =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).filter(isRefusalRow).length;
const delegationReceipt = (taskId: string): { status: string; stoppedByOwner?: true } | undefined =>
  existsSync(file("delegation-receipts.json")) ? (JSON.parse(readFileSync(file("delegation-receipts.json"), "utf8")) as any[]).find((r) => r.id === taskId) : undefined;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `
    const fs=await import('node:fs'), path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR, note=value=>fs.appendFileSync(path.join(data,'receipts'),JSON.stringify(value)+String.fromCharCode(10));
    const leases=new Map(), set=Map.prototype.set;
    const scopes=[];
    Map.prototype.set=function(k,v){if(v&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function')set.call(leases,v.identity.dispatchGeneration,v);
      if(v&&typeof v.threadId==='string'&&typeof v.generation==='string'&&typeof v.accepting==='boolean'&&v.waits instanceof Set&&!scopes.includes(v))scopes.push(v);return set.call(this,k,v);};
    // The real approval attention scopes (approval-attention.ts admit), observed read-only.
    // written whole and renamed into place: the test never reads a half-written snapshot
    setInterval(()=>{fs.writeFileSync(path.join(data,'attention.tmp'),JSON.stringify(scopes.map(s=>({threadId:s.threadId,generation:s.generation,accepting:s.accepting,retired:s.retired}))));fs.renameSync(path.join(data,'attention.tmp'),path.join(data,'attention'));},10).unref();
    setInterval(()=>{
      const arm=path.join(data,'refuse');if(!fs.existsSync(arm))return;
      // "<thread>" refuses the newest open lease of the thread; "<thread> <turn>" refuses that provider turn's lease (W14d: the earlier turn's)
      const [thread,turn]=fs.readFileSync(arm,'utf8').split(' '), lease=[...leases.values()].reverse().find(l=>l.identity.threadId===thread&&l.state==='open'&&l.providerTurnId&&(!turn||l.providerTurnId===turn));
      if(!lease)return;fs.unlinkSync(arm);lease.onLedgerRefused({state:'checking',reason:'not-built'});note({ev:'refused',thread});
    },10).unref();
    const { BUILT_IN_DRIVERS }=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const { newEventId }=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/contracts.ts")).href)});
    const { makeLedgerDriver }=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ledger-driver.ts")).href)});
    const driver=makeLedgerDriver(), create=driver.create;
    driver.create=async input=>{
      const instance=await create(input), adapter=instance.adapter;
      // an engine inside the server that answers each message and ends its turn: a long chat without one process for every line of it
      if(input.environment.FAKE_ANSWERS==='1'){
        const send=adapter.sendTurn.bind(adapter),on=adapter.onEvent.bind(adapter),sinks=new Set();adapter.onEvent=listener=>{sinks.add(listener);return on(listener);};
        adapter.sendTurn=async turn=>{const started=await send(turn);setTimeout(()=>{for(const part of [{type:'content.delta',streamKind:'assistant_text',delta:'answered'},{type:'turn.completed',ok:true}])for(const sink of sinks)
          sink({eventId:newEventId(),createdAt:new Date().toISOString(),provider:'fakeLedger',providerInstanceId:input.instanceId,threadId:turn.threadId,turnId:started.turnId,...part});},5);return started;};
        return instance;
      }
      // W14b: the ACP/Codex shape. The adapter declares fencedWrites and hands its turn id back before its first write, so a ledger refusal of the
      // accepted turn is a proven-unwritten seal (sealFencedUnwritten) whose refusal reaches the real acceptedBy callback and leaves a late ticket.
      if(input.environment.FAKE_FENCED==='1'){adapter.capabilities={...adapter.capabilities,fencedWrites:true};const send=adapter.sendTurn.bind(adapter);adapter.sendTurn=turn=>send({...turn,beforeSubmit:undefined});}
      const subscribe=adapter.onEvent.bind(adapter), interrupt=adapter.interruptTurn.bind(adapter);
      // Terminal delivery is held separately from the close receipt: a confirmed Stop can precede the ledger freeze.
      const held=[],sinks=new Set();adapter.onEvent=listener=>{sinks.add(listener);return subscribe(event=>{if(event.type!=='turn.completed')listener(event);else held.push(event);});};
      const deliver=batch=>{for(const event of batch)for(const sink of sinks)sink(event);};
      adapter.interruptTurn=async (thread,turn)=>{
        note({ev:'interrupt',thread,withId:turn!==undefined});
        const mode=fs.readFileSync(path.join(data,'mode'),'utf8');
        // W14d: the lease's own close of an EARLIER provider turn (a newer run already owns the thread): confirmed, and that turn's terminal
        // event lands late, after the replacement took the thread (the Windows taskkill shape the terminal fold's replacementOwnsThread names)
        if(mode==='retire'&&turn!==undefined){note({ev:'retired',thread,turn});setTimeout(()=>{const event={eventId:newEventId(),createdAt:new Date().toISOString(),provider:'fakeLedger',providerInstanceId:input.instanceId,type:'turn.completed',threadId:thread,turnId:turn,ok:false,stopReason:'interrupted'};for(const sink of sinks)sink(event);note({ev:'delivered',thread,turn});},50);return {closeConfirmed:true};}
        if(turn===undefined){note({ev:'held',thread});await new Promise(resolve=>{const t=setInterval(()=>{if(fs.existsSync(path.join(data,thread+'.release'))){clearInterval(t);resolve();}},5);});}
        if(mode==='rejected')throw new Error('fixture close rejected');
        if(mode==='unconfirmed')return {closeConfirmed:false,reason:'stop-failed'};
        if(mode==='legacy')return;
        const result=await interrupt(thread,turn), batch=held.splice(0);note({ev:'confirmed',thread});
        setTimeout(()=>{deliver(batch);note({ev:'drained',thread,withId:turn!==undefined});},50);return result;
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const cfgFile=path.join(data,'config.json'), cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.instances.receipt={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'ledger')}};
    cfg.instances.answers={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'answers'),FAKE_ANSWERS:'1'}};
    cfg.instances.fenced={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'ledger'),FAKE_FENCED:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

// JOINT RULING STOP-VS-REFUSAL (MAIN + MC63, 2026-11-17T20:55Z), quoted: "If the confirmed Stop receipt exists before the refusal freezes, the turn ends
// silent and the card shows the Stop. If the refusal freezes while the Stop is still HELD (unconfirmed), the refusal row is shown."
// On the hand-off chip: the owner pressed Stop on the running delegated turn, the engine had not confirmed the close when the refusal froze, so the
// chip must NOT read Stopped (and the receipt carries no owner flag); confirming the Stop afterwards never rewrites the frozen ending.
it("W14: a refusal that freezes while the owner's Stop of the running hand-off is still HELD ends its chip with the refusal, never Stopped", async () => {
  writeFileSync(file("mode"), "held");
  const source = (await api("POST", "/api/bots", { name: "W14 held source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: "W14 held target", modelSelection: { instanceId: "receipt", model: "ledger-1" } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = "__fixture_hold_authority__ W14 held source request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W14 held delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  await expect.poll(() => existsSync(file("ledger")) && readFileSync(file("ledger"), "utf8").includes(target.threadId), { timeout: 15_000 }).toBe(true);
  const drained = nextOwnerDrain(target.threadId);
  const stopping = api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId });
  await expect.poll(() => events().some(e => e.ev === "held" && e.thread === target.threadId)).toBe(true);
  writeFileSync(file("refuse"), target.threadId);
  await expect.poll(() => events().some(e => e.ev === "refused" && e.thread === target.threadId)).toBe(true);
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await stopping).status).toBe(200);
  // Decided at the freeze: the Stop is still held, so the hand-off ends with the refusal, not Stopped.
  await expect.poll(async () => (await chipName(source.threadId, taskId))?.startsWith("Ended"), { timeout: 10_000 }).toBe(true);
  const frozen = await chipName(source.threadId, taskId);
  expect(frozen).toBeDefined();
  expect(frozen).not.toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await stopping).status).toBe(200);
  expect(events().some(e => e.ev === "confirmed" && e.thread === target.threadId)).toBe(true);
  // Confirming the Stop later never rewrites the frozen ending.
  await drained();
  await settleNextTurn(target);
  const later = await chipName(source.threadId, taskId);
  expect(later).toBe(frozen);
  expect(later).not.toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
}, 60_000);

// W14b (Fable H1 on 87989cc047, server/index.ts acceptedBy late ticket): the same ruling when the refusal leaves a late-memory ticket. The delegated
// turn runs on a fencedWrites engine that has handed its id back and written nothing, so the ledger refusal is a proven-unwritten seal and the real
// acceptedBy callback freezes it and owes a ticket (the lease settle leaves the chip to that ticket). The owner's Stop is still HELD at that freeze and is
// confirmed only afterwards, before the ticket is decided at the close. The ticket must read the Stop as it was at the freeze: never Stopped, no owner flag.
it("W14b: a late-ticket refusal that freezes while the owner's Stop is still HELD never ends the hand-off Stopped, though the Stop confirms before the ticket is decided", async () => {
  writeFileSync(file("mode"), "held");
  const source = (await api("POST", "/api/bots", { name: "W14b held source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: "W14b held target", modelSelection: { instanceId: "fenced", model: "ledger-1" } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = "__fixture_hold_authority__ W14b held source request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W14b held delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  await expect.poll(() => existsSync(file("ledger")) && readFileSync(file("ledger"), "utf8").includes(target.threadId), { timeout: 15_000 }).toBe(true);
  const working = await chipName(source.threadId, taskId);
  expect(working).toBeDefined();
  const drained = nextOwnerDrain(target.threadId);
  const stopping = api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId });
  await expect.poll(() => events().some(e => e.ev === "held" && e.thread === target.threadId)).toBe(true);
  // the freeze, with the Stop still held: the late ticket is owed, so the chip is not ended yet (the lease settle leaves it to the ticket)
  writeFileSync(file("refuse"), target.threadId);
  await expect.poll(() => events().some(e => e.ev === "refused" && e.thread === target.threadId)).toBe(true);
  // the Stop confirms now, after the freeze and before the ticket is decided (the lease close waits on this same held interrupt)
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await stopping).status).toBe(200);
  expect(events().some(e => e.ev === "confirmed" && e.thread === target.threadId)).toBe(true);
  await expect.poll(async () => await chipName(source.threadId, taskId) !== working, { timeout: 10_000 }).toBe(true);
  const frozen = await chipName(source.threadId, taskId);
  expect(frozen).toBeDefined();
  expect(frozen).not.toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
  // ASTRA 4b24a2ca67 High (index.ts late ticket "none"): the Stop was HELD at the freeze, so the refusal is the fact. The target chat tells the refusal
  // row, and the hand-off ends with the refusal, never "stopped before it finished" (INVARIANT: never neither a refusal row nor a confirmed Stop).
  expect(frozen).not.toBe("Ended: stopped before it finished");
  expect(await refusalRows(target.threadId)).toBe(1);
  // and later never rewrites it
  await drained();
  await settleNextTurn(target);
  const later = await chipName(source.threadId, taskId);
  expect(later).toBe(frozen);
  expect(later).not.toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
  expect(await refusalRows(target.threadId)).toBe(1);
}, 60_000);

// W14c (ASTRA 4b24a2ca67 High, server/index.ts lastTicket "none"): the same ruling on the LAST rebuild. The delegated turn is refused at its late write
// FENCE_REBUILDS times with no Stop (each refusal rebuilds it on the real acceptedBy ladder), and the last rebuild is refused while the owner's Stop is
// still HELD. Its ticket has no rebuild left: the refusal row is told and the hand-off ends with the refusal, never "stopped before it finished".
it("W14c: the last rebuild refused while the owner's Stop is still HELD tells the refusal row and never ends the hand-off stopped", async () => {
  writeFileSync(file("mode"), "held");
  const source = (await api("POST", "/api/bots", { name: "W14c held source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: "W14c held target", modelSelection: { instanceId: "fenced", model: "ledger-1" } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = "__fixture_hold_authority__ W14c held source request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W14c held delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  const sends = () => sendsTo(target.threadId);
  const refused = () => events().filter(e => e.ev === "refused" && e.thread === target.threadId).length;
  await expect.poll(sends, { timeout: 15_000 }).toBeGreaterThan(0);
  // the first FENCE_REBUILDS (2) refusals, no Stop: each one rebuilds the same hand-off turn and sends it again
  for (let k = 1; k <= 2; k++) {
    const before = sends();
    writeFileSync(file("refuse"), target.threadId);
    await expect.poll(refused, { timeout: 15_000 }).toBe(k);
    await expect.poll(sends, { timeout: 15_000 }).toBeGreaterThan(before);
  }
  const working = await chipName(source.threadId, taskId);
  expect(working).toBeDefined();
  expect(await refusalRows(target.threadId)).toBe(0);
  // the last rebuild: the owner's Stop is held, then the refusal freezes, then the Stop confirms
  const drained = nextOwnerDrain(target.threadId);
  const stopping = api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId });
  await expect.poll(() => events().some(e => e.ev === "held" && e.thread === target.threadId)).toBe(true);
  writeFileSync(file("refuse"), target.threadId);
  await expect.poll(refused, { timeout: 15_000 }).toBe(3);
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await stopping).status).toBe(200);
  await expect.poll(async () => await chipName(source.threadId, taskId) !== working, { timeout: 10_000 }).toBe(true);
  const frozen = await chipName(source.threadId, taskId);
  expect(frozen).toBeDefined();
  expect(frozen).not.toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
  expect(frozen).not.toBe("Ended: stopped before it finished");
  expect(await refusalRows(target.threadId)).toBe(1);
  // and later never rewrites it
  await drained();
  await settleNextTurn(target);
  const later = await chipName(source.threadId, taskId);
  expect(later).toBe(frozen);
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
  expect(later).not.toBe("Ended: stopped before it finished");
  expect(await refusalRows(target.threadId)).toBe(1);
}, 90_000);

// W14d (ASTRA 3e668382c7 High + ASTRA dd3fd1454f High, server/index.ts late tickets: the rebuild ticket and the last-rebuild ticket). JOINT RULING
// STOP-VS-REFUSAL, quoted: "If the refusal freezes while the Stop is still HELD (unconfirmed), the refusal row is shown. INVARIANT: no turn ever ends
// with neither a refusal row nor a confirmed Stop." One row per ticket site (SITES.md): the delegated turn is accepted on the fencedWrites engine (for
// the last ticket, after FENCE_REBUILDS un-stopped refusals have walked the real rebuild ladder). The owner's Stop is a legacy one (the engine returns
// no close receipt), so it releases the run without confirming anything, and the owner sends the target a new message: a newer run owns the thread.
// Only then is the EARLIER turn refused at its late write. Its ticket is decided on its way out (the earlier turn's close lands while the replacement
// owns the thread). No Stop was confirmed, so the earlier turn must end with its refusal row (dd3fd1454f wrote nothing: neither), and that row must sit
// in the earlier turn's own place, before the successor's message, with the successor still the end of the thread (3e668382c7 appended it there).
// The "finished" rows (ASTRA 4f2032551b precheck): the successor's turn has already ended and released its run when the earlier ticket is decided, so
// no run owns the thread; the newer message that follows the earlier turn's own is what says the thread moved on, and the row still reads before it.
it.each([
  { site: "rebuild ticket", rebuilds: 0, successor: "running" },
  { site: "last-rebuild ticket", rebuilds: 2, successor: "running" },
  { site: "rebuild ticket, successor finished", rebuilds: 0, successor: "finished" },
  { site: "last-rebuild ticket, successor finished", rebuilds: 2, successor: "finished" },
])("W14d ($site): a late-ticket refusal of an earlier turn, decided after a newer run took the thread, tells its one refusal row in the earlier turn's place, never in the successor's", async ({ site, rebuilds, successor }) => {
  writeFileSync(file("mode"), "confirm");
  const source = (await api("POST", "/api/bots", { name: `W14d ${site} source`, modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: `W14d ${site} target`, modelSelection: { instanceId: "fenced", model: "ledger-1" } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = `__fixture_hold_authority__ W14d ${site} source request`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: `W14d ${site} delegated request`, depth: 0 }),
  });
  expect(queued.status).toBe(200);
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  const turns = () => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").split("\n").filter(line => line.includes(target.threadId) && line.includes('"turnId"')).map(line => JSON.parse(line).turnId as string) : [];
  const refused = () => events().filter(e => e.ev === "refused" && e.thread === target.threadId).length;
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(1);
  // the last-ticket row: un-stopped refusals first, each one rebuilding the same hand-off turn and sending it again
  for (let k = 1; k <= rebuilds; k++) {
    writeFileSync(file("refuse"), target.threadId);
    await expect.poll(refused, { timeout: 15_000 }).toBe(k);
    await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(k + 1);
  }
  const earlier = turns().at(-1)!;
  // the legacy Stop: answered at once with no close receipt, so the run is released and nothing is confirmed (no Stop fact for the refusal)
  writeFileSync(file("mode"), "legacy");
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId })).status).toBe(200);
  // a newer run takes the thread: the owner's own message to the target, accepted by the same engine
  expect((await api("POST", `/api/bots/${target.id}/messages`, { text: `W14d ${site} successor request`, threadId: target.threadId })).status).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(rebuilds + 2);
  expect(await refusalRows(target.threadId)).toBe(0);
  if (successor === "finished") {
    // the successor's turn ends (its own Stop, confirmed by the engine's close receipt, its terminal event delivered) and its run is released
    const confirmed = () => events().filter(e => e.ev === "confirmed" && e.thread === target.threadId).length;
    const before = confirmed();
    const drained = nextOwnerDrain(target.threadId);
    writeFileSync(file("mode"), "confirm");
    expect((await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId })).status).toBe(200);
    await expect.poll(confirmed, { timeout: 15_000 }).toBe(before + 1);
    await expect.poll(async () => (await api("GET", `/api/bots/${target.id}`)).body.bot?.threads?.find((t: any) => t.id === target.threadId)?.activity ?? (await api("GET", `/api/bots/${target.id}`)).body.bot?.activity, { timeout: 15_000 }).not.toBe("working");
    await drained();
    expect(await refusalRows(target.threadId)).toBe(0);
  }
  // only now is the EARLIER turn refused at its late write; the lease closes it, and its terminal event lands after the thread moved on
  writeFileSync(file("mode"), "retire");
  writeFileSync(file("refuse"), `${target.threadId} ${earlier}`);
  await expect.poll(refused, { timeout: 15_000 }).toBe(rebuilds + 1);
  await expect.poll(() => events().some(e => e.ev === "retired" && e.thread === target.threadId && e.turn === earlier), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => events().some(e => e.ev === "delivered" && e.thread === target.threadId && e.turn === earlier), { timeout: 1500 }).toBe(true);
  // the thread as it reads: the branch from its head back along the parent links (a spliced row is stored last but reads where its parent puts it)
  const stored = (await api("GET", `/api/threads/${target.threadId}/messages?limit=100`)).body.messages as any[];
  const head = stored.filter(m => !stored.some(other => other.parentId === m.id));
  const transcript: any[] = [];
  for (let m = head[0]; m; m = stored.find(other => other.id === m.parentId)) transcript.unshift(m);
  const rows = transcript.filter(isRefusalRow);
  // no Stop was confirmed, so the earlier turn ends with exactly one refusal row, its own (never with neither)
  expect({ heads: head.length, stored: stored.filter(isRefusalRow).length, refusalRowTurns: rows.map(m => m.turnId) }).toEqual({ heads: 1, stored: 1, refusalRowTurns: [earlier] });
  // ...told in the earlier turn's own place: directly after the delegated message it answers, before the successor's message; nothing of the earlier
  // turn reads after the successor's message, and the head of the thread is not the earlier turn's row
  const successorAt = transcript.findIndex(m => m.role === "user" && String(m.text ?? "").includes(`W14d ${site} successor request`));
  const answered = transcript.find(m => m.id === rows[0].parentId);
  expect({ successorFound: successorAt > 0, answers: String(answered?.text ?? "").includes(`W14d ${site} delegated request`), rowBeforeSuccessor: transcript.indexOf(rows[0]) < successorAt,
    earlierTurnRefusalAfterSuccessor: transcript.slice(successorAt).filter(isRefusalRow).length, headIsRow: head[0].id === rows[0].id })
    .toEqual({ successorFound: true, answers: true, rowBeforeSuccessor: true, earlierTurnRefusalAfterSuccessor: 0, headIsRow: false });
}, 90_000);

// W14e (ASTRA 36cc34e0aa High, server/index.ts settleWithCard: "a moved-on card continuation can append its refusal at the successor's head"). JOINT
// RULING STOP-VS-REFUSAL, quoted: "If the refusal freezes while the Stop is still HELD (unconfirmed), the refusal row is shown. INVARIANT: no turn ever
// ends with neither a refusal row nor a confirmed Stop." A card continuation's prompt is never stored in the thread, so the W14d splice (after the
// turn's own stored message) had no anchor and the row was appended at the head, in the successor's part of the transcript. The continuation here
// is the lane's own: the asker wake (wakeAsker -> startTurn cardContinuation) that follows a hand-off reply. Real routes throughout: the source asks
// through delegate-bot, its turn ends, the owner moves the source to the fencedWrites engine, the teammate's reply lands and wakes the source there.
// The wake is then stopped with a legacy Stop (no close receipt: nothing confirmed), the owner sends the source a new message (the successor), and
// only then is the wake's turn refused at its late write. Its one refusal row must read before the successor's message, never after it.
it.each([
  { site: "successor running", successor: "running" },
  { site: "successor finished", successor: "finished" },
])("W14e ($site): a late-ticket refusal of a card continuation (asker wake), decided after the thread moved on, tells its one refusal row before the successor's message, never at the successor's head", async ({ site, successor }) => {
  writeFileSync(file("mode"), "confirm");
  const source = (await api("POST", "/api/bots", { name: `W14e ${site} source`, modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: `W14e ${site} target`, modelSelection: { instanceId: "verification", model } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = `__fixture_hold_authority__ W14e ${site} source request`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  // the teammate's turn is held at its own gate, so its reply lands only after the source has ended its turn and moved engines
  const asked = `__fixture_hold_authority__ W14e ${site} delegated request`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: asked, depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const working = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
  expect((await api("PATCH", `/api/bots/${source.id}`, { modelSelection: { instanceId: "fenced", model: "ledger-1" } })).status).toBe(200);
  const turns = () => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").split("\n").filter(line => line.includes(source.threadId) && line.includes('"turnId"')).map(line => JSON.parse(line).turnId as string) : [];
  const refused = () => events().filter(e => e.ev === "refused" && e.thread === source.threadId).length;
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(asked), { timeout: 30_000 }).toBe(true);
  const teammate = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { pid: number };
  expect(turns().length).toBe(0);
  // the teammate replies: the source is woken by a card continuation (its prompt is not stored), accepted on the fencedWrites engine
  writeFileSync(join(fixture.fixtureFinishGateDir, String(teammate.pid)), "finish");
  await expect.poll(() => turns().length, { timeout: 30_000 }).toBe(1);
  const earlier = turns()[0];
  const before = (await api("GET", `/api/threads/${source.threadId}/messages?limit=100`)).body.messages as any[];
  // the wake's prompt is not a row of the thread: the only user message is the owner's first one
  expect(before.filter(m => m.role === "user").map(m => String(m.text ?? "").includes(held))).toEqual([true]);
  // the legacy Stop: answered at once with no close receipt, so the run is released and nothing is confirmed (no Stop fact for the refusal)
  writeFileSync(file("mode"), "legacy");
  writeFileSync(file(source.threadId + ".release"), "release");
  expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
  // the thread moves on: the owner's own message to the source, accepted by the same engine
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: `W14e ${site} successor request`, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(2);
  expect(await refusalRows(source.threadId)).toBe(0);
  if (successor === "finished") {
    // the successor's turn ends (its own Stop, confirmed by the engine's close receipt, its terminal event delivered) and its run is released
    const confirmed = () => events().filter(e => e.ev === "confirmed" && e.thread === source.threadId).length;
    const was = confirmed();
    const drained = nextOwnerDrain(source.threadId);
    writeFileSync(file("mode"), "confirm");
    expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
    await expect.poll(confirmed, { timeout: 15_000 }).toBe(was + 1);
    await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
    await drained();
    expect(await refusalRows(source.threadId)).toBe(0);
  }
  // only now is the wake's turn refused at its late write; the lease closes it, and its terminal event lands after the thread moved on
  writeFileSync(file("mode"), "retire");
  writeFileSync(file("refuse"), `${source.threadId} ${earlier}`);
  await expect.poll(refused, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => events().some(e => e.ev === "retired" && e.thread === source.threadId && e.turn === earlier), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => events().some(e => e.ev === "delivered" && e.thread === source.threadId && e.turn === earlier), { timeout: 1500 }).toBe(true);
  const stored = (await api("GET", `/api/threads/${source.threadId}/messages?limit=100`)).body.messages as any[];
  const head = stored.filter(m => !stored.some(other => other.parentId === m.id));
  const transcript: any[] = [];
  for (let m = head[0]; m; m = stored.find(other => other.id === m.parentId)) transcript.unshift(m);
  const rows = transcript.filter(isRefusalRow);
  const shape = transcript.map(m => `${m.role}/${m.kind}${m.turnId === earlier ? "*" : ""} ${String(m.tool?.name ?? m.text ?? "").slice(0, 60)}`).join("\n");
  // no Stop was confirmed, so the wake's turn ends with exactly one refusal row, its own (never with neither)
  expect({ heads: head.length, stored: stored.filter(isRefusalRow).length, refusalRowTurns: rows.map(m => m.turnId) }, shape).toEqual({ heads: 1, stored: 1, refusalRowTurns: [earlier] });
  // ...told in the wake's own place: after everything the thread held when the wake started (the row it is spliced after was there before the
  // successor's message), before the successor's message; nothing of the wake reads after that message, and the head of the thread is not its row
  const successorAt = transcript.findIndex(m => m.role === "user" && String(m.text ?? "").includes(`W14e ${site} successor request`));
  const placedAfter = transcript.findIndex(m => m.id === rows[0].parentId);
  expect({ successorFound: successorAt > 0, placedAfterEarlierRow: placedAfter >= 0 && placedAfter < successorAt, heldBeforeWake: before.some(m => m.id === rows[0].parentId) || transcript[placedAfter]?.turnId === earlier,
    rowBeforeSuccessor: transcript.indexOf(rows[0]) < successorAt, wakeRefusalAfterSuccessor: transcript.slice(successorAt).filter(isRefusalRow).length, headIsRow: head[0].id === rows[0].id }, shape)
    .toEqual({ successorFound: true, placedAfterEarlierRow: true, heldBeforeWake: true, rowBeforeSuccessor: true, wakeRefusalAfterSuccessor: 0, headIsRow: false });
}, 120_000);

// W14f (ASTRA precheck on d8e56ba511, server/index.ts lateOwnPlace: "a successor made by EDITING an earlier message forks the branch, so the row lands
// on a shared ancestor or, for a root edit, at the successor's head"). Same JOINT RULING and the same real routes as W14e, but the thread moves on by
// an EDIT (POST /api/bots/:id/messages/:id/edit, which forks the branch before its turn) of an owner message from before the wake: the first one (the
// thread's own greeting rows are its root, so this is the earliest edit an owner can make) or the one whose turn asked the teammate. The wake's one refusal row must stay on the wake's own branch, after the edited
// message's original, and never read on the edited branch: not at its head, not on an ancestor the two branches share.
it.each([
  { site: "first owner message edit", edits: "first" },
  { site: "later owner message edit", edits: "asker" },
  // ASTRA 1bd6bb0286: the wake's record is never bounded out while its ticket is owed: 300 other turns are accepted before the refusal
  { site: "later owner message edit after 300 other turns", edits: "asker", others: 300 },
])("W14f ($site): a late-ticket refusal of a card continuation, decided after an edit forked the thread, tells its one refusal row on the wake's own branch, never on the edited one", async ({ site, edits, others }) => {
  writeFileSync(file("mode"), "confirm");
  const source = (await api("POST", "/api/bots", { name: `W14f ${site} source`, modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: `W14f ${site} target`, modelSelection: { instanceId: "verification", model } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const working = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
  // the owner's first message: an ordinary turn that ends on its own (the root of the thread)
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: `W14f ${site} first request`, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
  const held = `__fixture_hold_authority__ W14f ${site} source request`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const asked = `__fixture_hold_authority__ W14f ${site} delegated request`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: asked, depth: 0 }),
  });
  expect(queued.status).toBe(200);
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
  expect((await api("PATCH", `/api/bots/${source.id}`, { modelSelection: { instanceId: "fenced", model: "ledger-1" } })).status).toBe(200);
  const turns = () => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").split("\n").filter(line => line.includes(source.threadId) && line.includes('"turnId"')).map(line => JSON.parse(line).turnId as string) : [];
  const refused = () => events().filter(e => e.ev === "refused" && e.thread === source.threadId).length;
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(asked), { timeout: 30_000 }).toBe(true);
  const teammate = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { pid: number };
  expect(turns().length).toBe(0);
  // the teammate replies: the source is woken by a card continuation (its prompt is not stored), accepted on the fencedWrites engine
  writeFileSync(join(fixture.fixtureFinishGateDir, String(teammate.pid)), "finish");
  await expect.poll(() => turns().length, { timeout: 30_000 }).toBe(1);
  const earlier = turns()[0];
  const before = (await api("GET", `/api/threads/${source.threadId}/messages?limit=100`)).body.messages as any[];
  const owners = before.filter(m => m.role === "user");
  expect(owners.map(m => String(m.text ?? ""))).toEqual([`W14f ${site} first request`, held]);
  const original = edits === "first" ? owners[0] : owners[1];
  // the legacy Stop (no close receipt: nothing confirmed), then the owner EDITS the earlier message: the branch forks before the edit's turn
  writeFileSync(file("mode"), "legacy");
  writeFileSync(file(source.threadId + ".release"), "release");
  expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
  await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
  const edited = `W14f ${site} edited request`;
  expect((await api("POST", `/api/bots/${source.id}/messages/${original.id}/edit`, { text: edited, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(2);
  expect(await refusalRows(source.threadId)).toBe(0);
  if (others) {
    // other owners' turns, each accepted through the real send route, while the wake's ticket is still owed
    const helpers = await Promise.all([0, 1, 2, 3].map(async n => (await api("POST", "/api/bots", { name: `W14f other ${n}`, modelSelection: { instanceId: "answers", model: "ledger-1" } })).body.bot));
    for (const bot of helpers) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    await Promise.all(helpers.map(async (bot, n) => {
      for (let i = 0; i < others / helpers.length; i++) {
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `W14f other ${n} ${i}`, threadId: bot.threadId })).status).toBe(202);
        await expect.poll(() => working(bot.id), { timeout: 60_000, interval: 20 }).toBe(false);
      }
    }));
  }
  // only now is the wake's turn refused at its late write
  writeFileSync(file("mode"), "retire");
  writeFileSync(file("refuse"), `${source.threadId} ${earlier}`);
  await expect.poll(refused, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => events().some(e => e.ev === "retired" && e.thread === source.threadId && e.turn === earlier), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => events().some(e => e.ev === "delivered" && e.thread === source.threadId && e.turn === earlier), { timeout: 1500 }).toBe(true);
  const stored = (await api("GET", `/api/threads/${source.threadId}/messages?limit=100`)).body.messages as any[];
  const leaf = (await api("GET", `/api/threads/${source.threadId}/messages?view=switch`)).body.activeLeafId as string;
  const chain = (from: string | undefined) => { const out: any[] = []; for (let m = stored.find(x => x.id === from); m; m = stored.find(x => x.id === m.parentId)) out.unshift(m); return out; };
  const active = chain(leaf);
  const rows = stored.filter(isRefusalRow);
  const shape = stored.map(m => `${m.id.slice(0, 8)}<-${String(m.parentId ?? "").slice(0, 8)} ${m.role}/${m.kind}${m.turnId === earlier ? "*" : ""} ${String(m.tool?.name ?? m.text ?? "").slice(0, 50)}`).join("\n") + `\nleaf ${String(leaf).slice(0, 8)}`;
  // no Stop was confirmed, so the wake's turn ends with exactly one refusal row, its own (never with neither)
  expect({ stored: rows.length, refusalRowTurns: rows.map(m => m.turnId) }, shape).toEqual({ stored: 1, refusalRowTurns: [earlier] });
  // ...on the wake's own branch: after the edited message's ORIGINAL (so the row's branch is the one the wake ran on), and nowhere on the edited
  // branch (not its head, not a shared ancestor); the edited branch still ends on the edit's own part, its head untouched by the row
  const own = chain(rows[0].id);
  expect({ editedOnActive: active.some(m => m.role === "user" && m.text === edited), activeRefusals: active.filter(isRefusalRow).length, headIsRow: leaf === rows[0].id,
    afterOriginal: own.some(m => m.id === original.id), onEditedBranch: active.some(m => m.id === rows[0].id) }, shape)
    .toEqual({ editedOnActive: true, activeRefusals: 0, headIsRow: false, afterOriginal: true, onEditedBranch: false });
}, 900_000); // the 300-turn case sends 75 owner turns per helper through the real route: 400 s was a load-sensitive cap (FIXAUDIT-1024-s1 timed out at 400006 ms with 11 sibling cases GREEN)
