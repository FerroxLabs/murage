// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-h122-transcript (Astra r2 b on bb97e10614, fixed r10 server/store.ts withTurnSender anchor in insertMessageAfter/insertMessageBefore).
// Owners: lane q1026-h122-transcript owns this witness and the server side (store.ts withTurnSender, transcript-page.ts senderWithheld);
// the late-refusal splice it drives is server/index.ts settleWithCard (bld1023-deleg-pack W14d, handoff-stop-refusal-api.test.ts), unchanged.
//
// A row spliced into a thread (not appended at its head) answers the turn it is parented on, so it takes that turn's sender context. Real path:
// the verification server, a signed door's turn on the fake ledger engine (the W14d instrumentation, copied verbatim), the real Stop route, an
// unsigned door's newer turn that takes the thread, then the earlier turn refused at its late write: its refusal row is spliced directly after
// the signed turn's message (index.ts settleWithCard(true) -> store.insertMessageAfter), never at the head. The unsigned door, whose turn is the
// head, must not be handed it; the signed door and the desktop read it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const send = async (proof: Record<string, string>, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...proof, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const api = (method: string, path: string, body?: unknown) => send(headers, method, path, body);
const file = (name: string) => join(fixture.info.dataDir, name);
const events = () => existsSync(file("receipts")) ? readFileSync(file("receipts"), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
const isRefusalRow = (m: any): boolean => m.kind === "activity" && (m.memoryNote === "resend" || (m.tool?.ok === false && /submission_refused/.test(m.tool?.errorDetails ?? "")));
const door = () => String(process.env.MURAGE_TEST_DOOR_TOKEN);
// a door request without the profile proof (the unsigned context) and a paired device with it (the signed context)
const unsigned = () => ({ "x-murage-companion": "1", "x-murage-door-token": door(), "x-murage-companion-token": door() });
const signed = () => ({ ...unsigned(), "x-murage-paired-profile": door() });
const rowsFor = async (proof: Record<string, string>, threadId: string): Promise<any[]> =>
  ((await send(proof, "GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages ?? []) as any[];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'), path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR, note=value=>fs.appendFileSync(path.join(data,'receipts'),JSON.stringify(value)+String.fromCharCode(10));
    const leases=new Map(), set=Map.prototype.set;
    const scopes=[];
    Map.prototype.set=function(k,v){if(v&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function')set.call(leases,v.identity.dispatchGeneration,v);
      if(v&&typeof v.threadId==='string'&&typeof v.generation==='string'&&typeof v.accepting==='boolean'&&v.waits instanceof Set&&!scopes.includes(v))scopes.push(v);return set.call(this,k,v);};
    // The real approval attention scopes (approval-attention.ts admit), observed read-only.
    // written whole and renamed into place: the test never reads a half-written snapshot
    // (Windows refuses the rename while the test has the file open; the next snapshot, 10 ms later, takes its place)
    setInterval(()=>{fs.writeFileSync(path.join(data,'attention.tmp'),JSON.stringify(scopes.map(s=>({threadId:s.threadId,generation:s.generation,accepting:s.accepting,retired:s.retired}))));try{fs.renameSync(path.join(data,'attention.tmp'),path.join(data,'attention'));}catch(error){if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(error.code))throw error;}},10).unref();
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
      // W14b: the ACP/Codex shape. The adapter declares fencedWrites and hands its turn id back before its first write, so a ledger refusal of the
      // accepted turn is a proven-unwritten seal (sealFencedUnwritten) whose refusal reaches the real acceptedBy callback and leaves a late ticket.
      if(input.environment.FAKE_FENCED==='1'){adapter.capabilities={...adapter.capabilities,fencedWrites:true};const send=adapter.sendTurn.bind(adapter);adapter.sendTurn=turn=>send({...turn,beforeSubmit:undefined});}
      const subscribe=adapter.onEvent.bind(adapter), interrupt=adapter.interruptTurn.bind(adapter);
      // Terminal delivery is held separately from the close receipt: a confirmed Stop can precede the ledger freeze.
      const held=[],sinks=new Set();adapter.onEvent=listener=>{sinks.add(listener);return subscribe(event=>{if(event.type!=='turn.completed')listener(event);else held.push(event);});};
      const deliver=()=>{for(const event of held.splice(0))for(const sink of sinks)sink(event);};
      adapter.interruptTurn=async (thread,turn)=>{
        note({ev:'interrupt',thread,withId:turn!==undefined});
        const mode=fs.readFileSync(path.join(data,'mode'),'utf8');
        // W14d: the lease's own close of an EARLIER provider turn (a newer run already owns the thread): confirmed, and that turn's terminal
        // event lands late, after the replacement took the thread (the Windows taskkill shape the terminal fold's replacementOwnsThread names)
        if(mode==='retire'&&turn!==undefined){note({ev:'retired',thread,turn});setTimeout(()=>{const event={eventId:newEventId(),createdAt:new Date().toISOString(),provider:'fakeLedger',providerInstanceId:input.instanceId,type:'turn.completed',threadId:thread,turnId:turn,ok:false,stopReason:'interrupted'};for(const sink of sinks)sink(event);},50);return {closeConfirmed:true};}
        if(turn===undefined){note({ev:'held',thread});await new Promise(resolve=>{const t=setInterval(()=>{if(fs.existsSync(path.join(data,thread+'.release'))){clearInterval(t);resolve();}},5);});}
        if(mode==='rejected')throw new Error('fixture close rejected');
        if(mode==='unconfirmed')return {closeConfirmed:false,reason:'stop-failed'};
        if(mode==='legacy')return;
        const result=await interrupt(thread,turn);note({ev:'confirmed',thread});setTimeout(deliver,50);return result;
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const cfgFile=path.join(data,'config.json'), cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.instances.receipt={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'ledger')}};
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

it("TS-INSERT: a refusal row spliced after a signed door's turn (the thread moved on to an unsigned door's turn) is that turn's: withheld from the unsigned door, read by the signed door and the desktop", async () => {
  writeFileSync(file("mode"), "confirm");
  const target = (await api("POST", "/api/bots", { name: "Insert sender target", modelSelection: { instanceId: "fenced", model: "ledger-1" } })).body.bot;
  expect((await api("PATCH", `/api/bots/${target.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const turns = () => existsSync(file("ledger")) ? readFileSync(file("ledger"), "utf8").split("\n").filter(line => line.includes(target.threadId) && line.includes('"turnId"')).map(line => JSON.parse(line).turnId as string) : [];
  const refused = () => events().filter(e => e.ev === "refused" && e.thread === target.threadId).length;
  const words = { signed: "Signed door's earlier request", unsigned: "Unsigned door's newer request" };
  const first = await send(signed(), "POST", `/api/bots/${target.id}/messages`, { text: words.signed, threadId: target.threadId });
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(1);
  const earlier = turns()[0]!;
  // the legacy Stop (W14d): answered at once with no close receipt, so the run is released and nothing is confirmed
  writeFileSync(file("mode"), "legacy");
  writeFileSync(file(target.threadId + ".release"), "release");
  expect((await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId })).status).toBe(200);
  // a newer run takes the thread: the unsigned door's own message
  const newer = await send(unsigned(), "POST", `/api/bots/${target.id}/messages`, { text: words.unsigned, threadId: target.threadId });
  expect(newer.status, JSON.stringify(newer.body)).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(2);
  // only now is the EARLIER (signed) turn refused at its late write; its row is spliced in its own place
  writeFileSync(file("mode"), "retire");
  writeFileSync(file("refuse"), `${target.threadId} ${earlier}`);
  await expect.poll(refused, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => events().some(e => e.ev === "retired" && e.thread === target.threadId && e.turn === earlier), { timeout: 15_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 1500));
  const all = await rowsFor(headers, target.threadId);
  const asked = { signed: all.find(m => m.role === "user" && m.text === words.signed), unsigned: all.find(m => m.role === "user" && m.text === words.unsigned) };
  const row = all.find(isRefusalRow);
  // the setup this witness rests on: both turns stored, one refusal row, spliced directly after the signed turn's message
  expect({ asked: Boolean(asked.signed && asked.unsigned), rows: all.filter(isRefusalRow).length, spliced: row?.parentId === asked.signed?.id })
    .toEqual({ asked: true, rows: 1, spliced: true });
  const has = async (proof: Record<string, string>) => (await rowsFor(proof, target.threadId)).some(m => m.id === row.id);
  expect({ unsigned: await has(unsigned()), signed: await has(signed()), desktop: await has(headers) }).toEqual({ unsigned: false, signed: true, desktop: true });
}, 90_000);

// r6/r9 NEXT item 1 (widget press): a press is one owner send (index.ts widgets respond -> sendStore.accept with transcriptSender), so its line is
// written as the context that pressed. The desktop's held turn shows a widget (the real show_widget internal route, chat-widgets-api.test.ts),
// the turn is stopped, and the signed door presses it: the press's line is withheld from the unsigned door, read by the signed door and the desktop.
it("TS-WIDGET-PRESS: a widget pressed from the signed door sends a line of the signed context (withheld from the unsigned door)", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Widget sender fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const marker = "__fixture_hold_authority__ widget press sender";
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: marker })).status).toBe(202);
  let token: string | undefined;
  await expect.poll(() => { try { const d = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return JSON.stringify(d?.prompt ?? "").includes(marker) ? (token = d.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN) : undefined; } catch { return undefined; } }, { timeout: 20_000 }).toBeTruthy();
  const shown = await fetch(`${fixture.info.url}/api/internal/show-widget`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ widget: { type: "Card", title: "Pick a length", confirm: { label: "Book it", action: { type: "book" } },
      children: [{ type: "Select", name: "length", label: "Length", options: [{ label: "30 minutes", value: "30" }, { label: "1 hour", value: "60" }] }] } }) });
  expect(shown.status).toBe(201);
  const widgetId = (await shown.json() as any).widgetId as string;
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((one: any) => one.id === bot.id && one.busy), { timeout: 15_000 }).toBe(false);
  const rev = (await rowsFor(headers, bot.threadId)).find(m => m.widget?.id === widgetId)?.widget?.rev ?? 0;
  const pressed = await send(signed(), "POST", `/api/threads/${bot.threadId}/widgets/${widgetId}/respond`, { ref: "confirm", rev, values: { length: "60" } });
  expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
  let line: any;
  await expect.poll(async () => (line = (await rowsFor(headers, bot.threadId)).find(m => m.role === "user" && m.text === pressed.body.text)) !== undefined, { timeout: 15_000 }).toBe(true);
  const has = async (proof: Record<string, string>) => (await rowsFor(proof, bot.threadId)).some(m => m.id === line.id);
  expect({ unsigned: await has(unsigned()), signed: await has(signed()), desktop: await has(headers) }).toEqual({ unsigned: false, signed: true, desktop: true });
  if ((await api("GET", "/api/bots?messages=0")).body.bots.some((one: any) => one.id === bot.id && one.busy)) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
}, 90_000);
