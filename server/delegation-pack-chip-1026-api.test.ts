// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H27 (ledger LEDGER-1026 H27, Sean 11-05 delegation-full-context): the owner sees what a hand-off lent. Real path on a booted server: the
// source bot's held turn calls /api/internal/delegate-bot (the pack is cut from the source chat), the server starts the target's turn (the chip
// turns Working), the target's send waits before its write (HOLD_PREFIX), then writes (the pack guard records the lent lines as prepared) and
// the hand-off ends. The "Delegated to" chip in the source chat names the pack only once lines were given (server/handoff-status.ts writeStatus),
// and the owner route GET /api/delegation-packs/:packId answers those lines. The client mounts the chip from that field (DelegationPack.mount.dom.test.ts).
// Owners: witness + chip field = q1026-delegview; pack core (enqueuePack, releaseDelegationPacks, the pack route) = OPEN NO-OWNER (design
// DESIGN-DELEGATION-DESIGN.md line 12); rulings = MAIN.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const INSTANCE = "packchip";
const LENT = "Juniper on Fifth is the restaurant for the dinner";
const FINAL = ["done", "partly_done", "ended", "no_answer", "stopped"];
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
const handoffChip = async (threadId: string) => (await messages(threadId)).find((m: any) => m.tool?.handoff)?.tool.handoff as { id: string; state: string; pack?: string } | undefined;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: `
    // the 1.0.25 memory core, as the booted pack row (delegation-pack-paused-1025-api.test.ts) runs it
    process.env.MURAGE_MEMCORE='1';
    const fs=await import('node:fs'); const path=await import('node:path');
    const dir=process.env.MURAGE_DATA_DIR;
    const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
    const driver=makeLateTerminalDriver();
    const create=driver.create.bind(driver);
    driver.create=async input=>{
      const instance=await create(input);
      const env=input.environment;
      // HOLD_PREFIX: every sendTurn waits, after its prompt was built and before the engine submits it, for the file <prefix><n>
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
    cfg.instances[${JSON.stringify(INSTANCE)}]={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:${JSON.stringify(INSTANCE)}+'-hold-',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,${JSON.stringify(INSTANCE)}+'-dump'),FAKE_LATE_PLAIN_SESSION:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("H27: the hand-off chip names its pack only once lines were lent, and the owner route answers those lines", async () => {
  const source = (await api("POST", "/api/bots", { name: "Pack source", modelSelection: { instanceId: "verification", model } })).body.bot;
  const lateModel = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === INSTANCE).models.options[0].id;
  const target = (await api("POST", "/api/bots", { name: "Pack target", modelSelection: { instanceId: INSTANCE, model: lateModel } })).body.bot;
  for (const bot of [source, target]) expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const sourceIdle = () => expect.poll(async () => (await api("GET", `/api/bots/${source.id}/tasks/${source.threadId}`)).body.task?.busy === true, { timeout: 30_000 }).toBe(false);

  // The source chat: the owner's line that will be lent, then the held turn that hands the job over.
  expect((await api("POST", `/api/bots/${source.id}/messages`, { text: LENT, threadId: source.threadId })).status).toBe(202);
  await expect.poll(async () => (await messages(source.threadId)).some((m: any) => m.role === "bot" && m.kind === "text"), { timeout: 30_000 }).toBe(true);
  await sourceIdle();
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

  // Started and held before its write: the chip says Working and names no pack, because nothing has been given yet.
  const hold = dataFile(`${INSTANCE}-hold-1`);
  await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 60_000 }).toBe(true);
  expect(readFileSync(`${hold}.waiting`, "utf8")).toBe(target.threadId);
  await expect.poll(async () => (await handoffChip(source.threadId))?.state, { timeout: 30_000 }).toBe("working");
  const working = await handoffChip(source.threadId);
  expect({ state: working?.state, pack: working?.pack ?? null }).toEqual({ state: "working", pack: null });

  // The write goes through (the pack guard records the lent line), the hand-off ends: the final chip names the pack.
  writeFileSync(hold, "");
  await expect.poll(async () => FINAL.includes((await handoffChip(source.threadId))?.state ?? ""), { timeout: 60_000 }).toBe(true);
  const final = await handoffChip(source.threadId);
  expect({ lent: frames(target.threadId)[0]?.includes(LENT) }).toEqual({ lent: true });
  expect({ final: FINAL.includes(final?.state ?? ""), pack: typeof final?.pack }).toEqual({ final: true, pack: "string" });

  // The owner route answers the lent line for that pack, read live; without the owner's desktop proof it is not there.
  const opened = await api("GET", `/api/delegation-packs/${final!.pack}`);
  expect({ status: opened.status, lent: (opened.body?.rows ?? []).some((row: any) => row.state === "text" && row.text === LENT) }).toEqual({ status: 200, lent: true });
  const stranger = await fetch(`${fixture.info.url}/api/delegation-packs/${final!.pack}`);
  expect(stranger.status).toBe(404);
}, 240_000);
