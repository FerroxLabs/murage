// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: deleg-pack (1.0.24 sweep2, ASTRA 99ed654a59 LATE High at server/index.ts lateOwnPlace): the place of a card continuation's late refusal row
// is found by walking the thread's own branch, and that walk must not stop at a size cap while the ticket is owed. W14f's 300 turns ran on OTHER bots'
// threads (record retention only); this witness pushes the owed ticket's OWN thread past 512 rows with the owner's real messages to that thread.
// Same real routes and fixture as handoff-stop-refusal-api.test.ts (W14e "successor finished"): delegate-bot, the teammate's reply waking the asker,
// the real Stop and send routes, the real ledger lease refusal. Restoring `step < 512` on the unstored walk puts the row at the thread's head (RED at L1).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const events = () => existsSync(file("receipts")) ? readFileSync(file("receipts"), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
/** The refusal row(s) of a thread: the late-refusal card (error, submission_refused) or its D7 resend row. */
const isRefusalRow = (m: any): boolean => m.kind === "activity" && (m.memoryNote === "resend" || (m.tool?.ok === false && /submission_refused/.test(m.tool?.errorDetails ?? "")));
const refusalRows = async (threadId: string): Promise<number> =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).filter(isRefusalRow).length;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'), path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR, note=value=>fs.appendFileSync(path.join(data,'receipts'),JSON.stringify(value)+String.fromCharCode(10));
    const leases=new Map(), set=Map.prototype.set;
    Map.prototype.set=function(k,v){if(v&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function')set.call(leases,v.identity.dispatchGeneration,v);return set.call(this,k,v);};
    // 290+ turns on one thread: a lease that is no longer open can never be refused, so the fixture lets it go (holding every lease ran the server
    // out of heap); the server's own heap is noted every 5 s so a real growth still shows in the receipts
    setInterval(()=>{for(const [k,l] of leases)if(l.state!=='open')leases.delete(k);},1000).unref();
    setInterval(()=>note({ev:'heap',mb:Math.round(process.memoryUsage().heapUsed/1048576)}),5000).unref();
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
        const on=adapter.onEvent.bind(adapter),sinks=new Set();let serial=0;adapter.onEvent=listener=>{sinks.add(listener);return on(listener);};
        adapter.sendTurn=async turn=>{
          const turnId='answer-'+(++serial),emit=part=>{for(const sink of sinks)sink({eventId:newEventId(),createdAt:new Date().toISOString(),provider:'fakeLedger',providerInstanceId:input.instanceId,threadId:turn.threadId,turnId,...part},turn.sourceContext);};
          turn.beforeSubmit?.();emit({type:'turn.started'});
          setTimeout(()=>{emit({type:'content.delta',streamKind:'assistant_text',delta:'answered'});emit({type:'turn.completed',ok:true});},5);return {turnId};
        };
        return instance;
      }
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
        if(mode==='retire'&&turn!==undefined){note({ev:'retired',thread,turn});setTimeout(()=>{const event={eventId:newEventId(),createdAt:new Date().toISOString(),provider:'fakeLedger',providerInstanceId:input.instanceId,type:'turn.completed',threadId:thread,turnId:turn,ok:false,stopReason:'interrupted'};for(const sink of sinks)sink(event);note({ev:'delivered',thread,turn});},50);return {closeConfirmed:true};}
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
    cfg.instances.answers={driver:'fakeLedger',environment:{FAKE_ANSWERS:'1'}};
    cfg.instances.fenced={driver:'fakeLedger',environment:{FAKE_LEDGER_DUMP:path.join(data,'ledger'),FAKE_FENCED:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

const SUCCESSORS = 300;
it("L1: a card continuation's late refusal row is told in the wake's own place when its own thread has moved on by more than 512 rows", async () => {
  // a failure prints the booted server's own log tail (it lives in the runner's temp dir, which a remote run does not keep)
  onTestFailed(() => { try { console.error(readFileSync(fixture.info.logPath, "utf8").split("\n").slice(-120).join("\n")); } catch { /* no log */ } console.error(`server heap MB every 5 s: ${events().filter(e => e.ev === "heap").map(e => e.mb).join(" ")}`); });
  writeFileSync(file("mode"), "confirm");
  const source = (await api("POST", "/api/bots", { name: "L1 long source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const target = (await api("POST", "/api/bots", { name: "L1 long target", modelSelection: { instanceId: "verification", model } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const held = "__fixture_hold_authority__ L1 long source request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: held, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(held), { timeout: 15_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  const asked = "__fixture_hold_authority__ L1 long delegated request";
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
  writeFileSync(join(fixture.fixtureFinishGateDir, String(teammate.pid)), "finish");
  await expect.poll(() => turns().length, { timeout: 30_000 }).toBe(1);
  const earlier = turns()[0];
  // the legacy Stop (nothing confirmed), then the owner's own message: the thread moves on; that turn ends by its own confirmed Stop
  writeFileSync(file("mode"), "legacy");
  writeFileSync(file(source.threadId + ".release"), "release");
  expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "L1 long successor request", threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => turns().length, { timeout: 15_000 }).toBe(2);
  const confirmed = () => events().filter(e => e.ev === "confirmed" && e.thread === source.threadId).length;
  const was = confirmed();
  writeFileSync(file("mode"), "confirm");
  expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
  await expect.poll(confirmed, { timeout: 15_000 }).toBe(was + 1);
  await expect.poll(() => working(source.id), { timeout: 15_000 }).toBe(false);
  expect(await refusalRows(source.threadId)).toBe(0);
  // the owed ticket's OWN thread keeps moving: the owner's real messages to this thread, each answered and ended by an engine that is not the refused one
  expect((await api("PATCH", `/api/bots/${source.id}`, { modelSelection: { instanceId: "answers", model: "ledger-1" } })).status).toBe(200);
  for (let i = 0; i < SUCCESSORS; i++) {
    expect((await api("POST", `/api/bots/${source.id}/messages`, { text: `L1 long later ${i}`, threadId: source.threadId })).status).toBe(202);
    await expect.poll(() => working(source.id), { timeout: 15_000, interval: 10 }).toBe(false);
  }
  expect(await refusalRows(source.threadId)).toBe(0);
  console.info(`server heap MB every 5 s: ${events().filter(e => e.ev === "heap").map(e => e.mb).join(" ")}`);
  // only now is the wake's turn refused at its late write
  writeFileSync(file("mode"), "retire");
  writeFileSync(file("refuse"), `${source.threadId} ${earlier}`);
  await expect.poll(refused, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => events().some(e => e.ev === "retired" && e.thread === source.threadId && e.turn === earlier), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => events().some(e => e.ev === "delivered" && e.thread === source.threadId && e.turn === earlier), { timeout: 1500 }).toBe(true);
  // the whole active branch, newest first, by the real branch pages
  const leaf = (await api("GET", `/api/threads/${source.threadId}/messages?view=switch`)).body.activeLeafId as string;
  const newestFirst: any[] = [];
  for (let from: string | undefined = leaf; from;) {
    const page: any = (await api("GET", `/api/threads/${source.threadId}/messages?branchFrom=${from}&limit=200`)).body;
    newestFirst.push(...[...page.messages].reverse());
    from = page.olderFrom ?? undefined;
  }
  // the branch in parent order, from the leaf by parentId (as W14e reads it): a page lists its rows by storage position (message-db.ts branchChain),
  // and the spliced row is stored last, so the page order cannot tell its place
  const byId = new Map(newestFirst.map(m => [m.id, m]));
  const transcript: any[] = [];
  for (let m = byId.get(leaf), seen = new Set<string>(); m && !seen.has(m.id); m = m.parentId ? byId.get(m.parentId) : undefined) { seen.add(m.id); transcript.unshift(m); }
  expect(transcript.length, "the parent walk reads every row the branch pages returned").toBe(byId.size);
  const rows = transcript.filter(isRefusalRow);
  const successorAt = transcript.findIndex(m => m.role === "user" && String(m.text ?? "").includes("L1 long successor request"));
  const shape = transcript.length > 60 ? `${transcript.length} rows, successor at ${successorAt}, refusal rows at ${rows.map(r => transcript.indexOf(r))}` : transcript.map(m => `${m.role}/${m.kind} ${String(m.text ?? "").slice(0, 40)}`).join("\n");
  // the walk the row's place needs is longer than the old cap: more than 512 rows sit after the wake's own place
  expect(transcript.length - (successorAt + 1), shape).toBeGreaterThan(512);
  // the wake's turn ends with exactly one refusal row, told in its own place: before the successor's message, never at the thread's head
  expect({ rows: rows.length, rowTurns: rows.map(m => m.turnId), rowBeforeSuccessor: rows[0] !== undefined && transcript.indexOf(rows[0]) < successorAt,
    headIsRow: transcript[transcript.length - 1]?.id === rows[0]?.id, anyAfterSuccessor: transcript.slice(successorAt).filter(isRefusalRow).length }, shape)
    .toEqual({ rows: 1, rowTurns: [earlier], rowBeforeSuccessor: true, headIsRow: false, anyAfterSuccessor: 0 });
}, 900_000);
