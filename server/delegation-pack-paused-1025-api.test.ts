// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Q-PACK-BOOTED (MAIN-RULING :12395, ASTRA :12823, q1025-memraw-forget): with the 1.0.25 core on (MURAGE_MEMCORE=1) and memory paused, a
// delegated turn on a booted server still gets the lines its source bot lent it (the job's hand-off, not recall), and thread_search called
// with that same turn's own memory credential answers MEMORY_NOT_ACTIVE. Real path: the source bot's held turn calls
// /api/internal/delegate-bot (the pack is cut from the source chat), the server dispatches the target's turn (releaseDelegationPacks at the
// dispatch, server/index.ts), the target's send waits after its prompt was built (HOLD_PREFIX) and the engine wrapper writes down the turn's
// memory mount; the row calls the shipped thread-search route with that credential while the turn is held, then lets the write through.
// Owners: witness = q1025-memraw-forget; pack release (thread-recall.ts releaseDelegationPacks) = delegation-pack; thread tools mode check
// (thread-recall.ts threadRecallRoute) = q1025-memraw-forget; rulings = MAIN.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { THREAD_CALLS_PER_TURN } from "./thread-recall.ts";

const INSTANCE = "packpaused";
const LENT = "Juniper on Fifth is the restaurant for the dinner";
let fixture: VerificationServer, headers: Record<string, string> = {}, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed };
};
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** The bytes the target engine was given, one entry per write the fence let through (FAKE_LATE_DUMP_FRAME). */
const frames = (threadId: string) => (existsSync(dataFile(`${INSTANCE}-dump`)) ? readFileSync(dataFile(`${INSTANCE}-dump`), "utf8").trim().split("\n").filter(Boolean) : [])
  .map(line => JSON.parse(line)).filter(row => row.prompt && row.threadId === threadId && typeof row.frame === "string").map(row => row.frame as string);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    // the cutover switch, set in the server process before it serves (the launcher hands a fixed environment to its child)
    process.env.MURAGE_MEMCORE='1';
    const fs=await import('node:fs'); const path=await import('node:path');
    const dir=process.env.MURAGE_DATA_DIR;
    const {turnSecret}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/turn-credential.ts")).href)});
    const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
    const driver=makeLateTerminalDriver();
    const create=driver.create.bind(driver);
    driver.create=async input=>{
      const instance=await create(input);
      const env=input.environment;
      // HOLD_PREFIX: every sendTurn waits, after its prompt was built and before the engine submits it, for <prefix><n>; while it waits,
      // <prefix><n>.mount holds the turn's memory mount as the engine was handed it (its URL and credential, and the threadRecall flag)
      if(env.HOLD_PREFIX){
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{
          const base=path.join(dir,env.HOLD_PREFIX+(++n));
          const memory=turn.integrations?.memory?.env;
          fs.writeFileSync(base+'.mount',JSON.stringify(memory?{url:memory.MURAGE_HARNESS_URL,token:turnSecret('MURAGE_MEMORY_TOKEN',memory),threadRecall:turn.threadRecall===true}:null));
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
    cfg.instances[${JSON.stringify(INSTANCE)}]={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:${JSON.stringify(INSTANCE)}+'-hold-',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,${JSON.stringify(INSTANCE)}+'-dump'),FAKE_LATE_PLAIN_SESSION:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("Q-PACK-BOOTED: memory paused on the 1.0.25 core, a delegated turn still gets its lent lines and thread_search in that turn answers MEMORY_NOT_ACTIVE", async () => {
  const source = (await api("POST", "/api/bots", { name: "Pack source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const lateModel = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === INSTANCE).models.options[0].id;
  const target = (await api("POST", "/api/bots", { name: "Pack target", modelSelection: { instanceId: INSTANCE, model: lateModel } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const sourceIdle = () => expect.poll(async () => (await api("GET", `/api/bots/${source.id}/tasks/${source.threadId}`)).body.task?.busy === true, { timeout: 30_000 }).toBe(false);

  // The source chat: the owner's lent line, then memory paused in Settings, then the held turn that hands the job over.
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: LENT, threadId: source.threadId })).status).toBe(202);
  await expect.poll(async () => (await messages(source.threadId)).some((m: any) => m.role === "bot" && m.kind === "text"), { timeout: 30_000 }).toBe(true);
  await sourceIdle();
  let paused = 0;
  try {
    paused = (await api("POST", "/api/memory/action", { action: "configure", mode: "paused" })).status;
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "__fixture_hold_authority__ hand the dinner booking over", threadId: source.threadId })).status).toBe(202);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes("hand the dinner booking over"), { timeout: 30_000 }).toBe(true);
    const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
    const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
    expect(token).toMatch(/^[a-f0-9]{48}$/);
    const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "Book the dinner table", depth: 0 }) });
    expect(queued.status, await queued.clone().text()).toBe(200);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
    await sourceIdle();

    // The delegated turn, built and held before its write: the row is the engine, calling thread_search with the turn's own mount.
    const hold = dataFile(`${INSTANCE}-hold-1`);
    await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 60_000 }).toBe(true);
    expect(readFileSync(`${hold}.waiting`, "utf8")).toBe(target.threadId);
    const mount = JSON.parse(readFileSync(`${hold}.mount`, "utf8")) as { url: string; token: string; threadRecall: boolean } | null;
    const threadSearch = async () => {
      if (!mount) return null;
      const searched = await fetch(new URL("/api/internal/memory/thread-search", mount.url), { method: "POST",
        headers: { authorization: `Bearer ${mount.token}`, "content-type": "application/json" }, body: JSON.stringify({ query: "Juniper" }) });
      return [searched.status, await searched.json().catch(() => null)];
    };
    // One call more than a turn may make (THREAD_CALLS_PER_TURN, thread-recall.ts), all while paused: each is refused as paused before it is
    // counted, so the last one is not refused for the calls it never made.
    const search: unknown[] = [];
    for (let i = 0; i <= THREAD_CALLS_PER_TURN; i++) search.push(JSON.stringify(await threadSearch()));
    writeFileSync(hold, "");
    await expect.poll(() => frames(target.threadId).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const written = frames(target.threadId);
    // paused: 200 from Settings. mounted: the paused turn still carries the thread tools (index.ts: memory off/paused keeps the mount for a
    // turn that reaches threads). lent: the one write carries the task AND the lent line. search: every paused call, the cap+1st too, is
    // refused as paused with no hits.
    expect({ paused, mounted: mount?.threadRecall ?? null, writes: written.length, task: written[0]?.includes("Book the dinner table"), lent: written[0]?.includes(LENT),
      search: [...new Set(search)], calls: search.length })
      .toEqual({ paused: 200, mounted: true, writes: 1, task: true, lent: true,
        search: [JSON.stringify([409, { error: "MEMORY_NOT_ACTIVE" }])], calls: THREAD_CALLS_PER_TURN + 1 });
  } finally { await api("POST", "/api/memory/action", { action: "configure", mode: "active" }); }
}, 180_000);
