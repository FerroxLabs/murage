// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-PACK-REDISPATCH (1.0.26 integration, ASTRA :12417/:12423): a delegated turn whose pack the guard withdraws at the engine write is
// rebuilt WITHOUT the pack, on a booted server, through BOTH redispatch literals of server/index.ts: the refusal before the engine handed
// its turn back (setup site, `return startTurn(... memoryRedispatch ...)`) and the late refusal after the hand-back (FAKE_LATE_HANDBACK,
// `void rebuildRefusedDirectTurn(... startTurn(... memoryRedispatch ...))`). Real path: the source bot's held turn calls /api/internal/delegate-bot (the pack is cut from
// the source chat), the target's send waits after its prompt was built (HOLD_PREFIX), the owner switches the source chat to an earlier
// version (POST /api/bots/:id/messages/:id/edit), the guard refuses the write (G4), the server re-prepares and starts the turn again through
// its redispatch literal. The owner switches back (POST /api/bots/:id/active-branch) while the rebuild waits, before the turn is prepared again, so the loan is eligible again: only the
// packSuppressed the redispatch carries keeps the withdrawn pack out of the rebuilt prompt.
// Owners: witness = q1026-memint; redispatch literals (server/index.ts startTurn memoryRedispatch) = delegation-pack (L5b-3); rulings = MAIN.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const SITES = [{ site: "setup refusal", instance: "packheld", handback: false }, { site: "late refusal", instance: "packlate", handback: true }] as const;
const LENT = "Juniper on Fifth is the restaurant for the dinner";
let fixture: VerificationServer, headers: Record<string, string> = {}, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed };
};
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const log = () => existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8") : "";
const count = (needle: string) => log().split(needle).length - 1;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** The bytes the target engine was given, one entry per write the fence let through (FAKE_LATE_DUMP_FRAME). */
const frames = (instance: string, threadId: string) => (existsSync(dataFile(`${instance}-dump`)) ? readFileSync(dataFile(`${instance}-dump`), "utf8").trim().split("\n").filter(Boolean) : [])
  .map(line => JSON.parse(line)).filter(row => row.prompt && row.threadId === threadId && typeof row.frame === "string").map(row => row.frame as string);
const waitHold = async (instance: string, n: number, threadId: string) => {
  const base = dataFile(`${instance}-hold-${n}`);
  await expect.poll(() => existsSync(`${base}.waiting`), { timeout: 60_000 }).toBe(true);
  expect(readFileSync(`${base}.waiting`, "utf8")).toBe(threadId);
  return () => writeFileSync(base, "");
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const dir=process.env.MURAGE_DATA_DIR;
    const {registerHooks}=await import('node:module');
    // REBUILD_WAIT: a refused turn's rebuild waits, before it starts the turn again, while <dir>/rebuild-wait-<thread> is armed
    globalThis.__rebuildWait=async threadId=>{
      const flag=path.join(dir,'rebuild-wait-'+threadId);
      if(!fs.existsSync(flag))return;
      fs.rmSync(flag,{force:true});fs.writeFileSync(flag+'.waiting','');
      await new Promise(resolve=>{const timer=setInterval(()=>{if(!fs.existsSync(flag+'.released'))return;clearInterval(timer);resolve();},10);});
    };
    registerHooks({load(url,context,next){
      if(!url.endsWith('/server/index.ts'))return next(url,context);
      let source=fs.readFileSync(new URL(url),'utf8');
      const settle='  if (!directRuns.rebuilding(held)) { memoryRefusalCauses.delete(messageId); freeThreadAfterRebuild(held, owner); return { kind: "stopped" }; }';
      if(!source.includes(settle))throw Error('rebuild settle fixture anchor moved');
      source=source.replace(settle,'  await globalThis.__rebuildWait(held.threadId);\\n'+settle);
      return {format:'module-typescript',shortCircuit:true,source};
    }});
    const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
    const driver=makeLateTerminalDriver();
    const create=driver.create.bind(driver);
    driver.create=async input=>{
      const instance=await create(input);
      const env=input.environment;
      // HOLD_PREFIX: every sendTurn waits, after its prompt was built and before the engine submits it, for <prefix><n>
      if(env.HOLD_PREFIX){
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{
          const base=path.join(dir,env.HOLD_PREFIX+(++n));
          fs.writeFileSync(base+'.waiting',turn.threadId);
          await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});
          return send(turn);
        };
      }
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.computer={...cfg.computer,defaultForNewBots:'off'};
    for(const {instance,handback} of ${JSON.stringify(SITES)})cfg.instances[instance]={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:instance+'-hold-',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,instance+'-dump'),...(handback?{FAKE_LATE_HANDBACK:'1'}:{FAKE_LATE_PLAIN_SESSION:'1'})}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => {
  try { if (fixture && process.env.PACK_REDISPATCH_EVIDENCE) writeFileSync(join(process.env.PACK_REDISPATCH_EVIDENCE, "server.log"), log()); }
  finally { await fixture?.close(); }
});

it.each(SITES)("W-PACK-REDISPATCH ($site): a pack the guard withdrew at the write stays out of the rebuilt turn even after its source is eligible again", async ({ instance, handback }) => {
  const source = (await api("POST", "/api/bots", { name: "Pack source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const lateModel = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instance).models.options[0].id;
  const target = (await api("POST", "/api/bots", { name: "Pack target", modelSelection: { instanceId: instance, model: lateModel } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);

  // The source chat: the owner's lent line, then the held turn that hands the job over.
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: LENT, threadId: source.threadId })).status).toBe(202);
  await expect.poll(async () => (await messages(source.threadId)).some((m: any) => m.role === "bot" && m.kind === "text"), { timeout: 30_000 }).toBe(true);
  const sourceIdle = () => expect.poll(async () => (await api("GET", `/api/bots/${source.id}/tasks/${source.threadId}`)).body.task?.busy === true, { timeout: 30_000 }).toBe(false);
  await sourceIdle();
  const firstOwner = (await messages(source.threadId)).find((m: any) => m.role === "user" && m.text === LENT);
  expect(firstOwner).toBeDefined();
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: `__fixture_hold_authority__ hand the dinner booking over (${instance})`, threadId: source.threadId })).status).toBe(202);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(`hand the dinner booking over (${instance})`), { timeout: 30_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "Book the dinner table", depth: 0 }) });
  expect(queued.status, await queued.clone().text()).toBe(200);
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
  await sourceIdle();
  const sourceLeaf = (await messages(source.threadId)).at(-1).id as string;
  // Send 1 of the delegated turn: built with the pack, held before its write. The owner edits the source's first line: the source chat
  // now shows the edited version, and the lent lines are off its branch.
  const pass1 = await waitHold(instance, 1, target.threadId);
  writeFileSync(dataFile(`rebuild-wait-${target.threadId}`), "");
  const withdrawn = count("[deleg.pack.withdrawn] reason=G4"), late = count(`at a late submission on thread ${target.threadId}; re-preparing`);
  expect((await api("POST", `/api/bots/${source.id}/messages/${firstOwner.id}/edit`, { text: "Pick any place near the office", threadId: source.threadId })).status).toBe(202);
  await sourceIdle();
  pass1();
  await expect.poll(() => count("[deleg.pack.withdrawn] reason=G4"), { timeout: 30_000 }).toBe(withdrawn + 1);
  // The row's site: the late refusal is rebuilt from the hand-back path, the setup refusal is not.
  expect(count(`at a late submission on thread ${target.threadId}; re-preparing`) - late).toBe(handback ? 1 : 0);
  // The rebuild waits before it starts the turn again; the owner switches the source back meanwhile, so the loan itself is eligible again
  // when the redispatched turn is prepared.
  await expect.poll(() => existsSync(dataFile(`rebuild-wait-${target.threadId}.waiting`)), { timeout: 30_000 }).toBe(true);
  expect((await api("POST", `/api/bots/${source.id}/active-branch`, { threadId: source.threadId, messageId: sourceLeaf })).body.activeLeafId).toBe(sourceLeaf);
  writeFileSync(dataFile(`rebuild-wait-${target.threadId}.released`), "");
  (await waitHold(instance, 2, target.threadId))();
  await expect.poll(() => frames(instance, target.threadId).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const written = frames(instance, target.threadId);
  // Only the rebuilt send reached the engine (send 1 was refused at the fence), and it carries the task but none of the withdrawn pack.
  expect(written).toHaveLength(1);
  expect(written[0]).toContain("Book the dinner table");
  expect(written[0]).not.toContain(LENT);
}, 180_000);
