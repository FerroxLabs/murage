// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SE10 (SWEEP-deadend-1210, ASTRA d54e82f7d9): a Windows engine launch that Murage could not put under its control fails the turn, and
// the owner reads that failure as the row the server stores for runtime.error (server/index.ts, `error: <reason cut at
// ERROR_MESSAGE_MAX>`). The row read "error: spawn failed: Murage could not keep ... if it keeps happening," with "reinstall Murage"
// cut off. It now carries the whole remedy and no "spawn failed" prefix.
// Real server process, real HTTP routes, the server's own runtime.error row. The fixture engine fails its launch the way every engine
// driver does on a spawn error: the error spawnCli raises for a refused containment (code ECONTAIN, reason in brackets, as
// server/procs.ts builds it), worded by the real describeSpawnFailure. That spawnCli raises that error on simulated Windows is the
// SE10 row in server/procs-owned-windows.test.ts; containment cannot run in this Linux container.
// Owners: this witness and server/procs.ts SE10 = lane q1026-fix-errors2; the runtime.error row = its owner as before.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const INSTANCE = "se10refused";
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = await response.json().catch(() => ({})) as any;
  expect(response.status, JSON.stringify(answer)).toBeLessThan(300);
  return answer;
};

beforeAll(async () => {
  const module = (name: string) => JSON.stringify(pathToFileURL(join(process.cwd(), name)).href);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const {BUILT_IN_DRIVERS}=await import(${module("server/drivers/builtIn.ts")});
    const {makeLateTerminalDriver}=await import(${module("server/testing/fake-late-terminal-driver.ts")});
    const {describeSpawnFailure,ENGINE_CONTAINMENT_MESSAGE,ENGINE_CONTAINMENT_CODE}=await import(${module("server/procs.ts")});
    const driver=makeLateTerminalDriver({fencedDefaults:true});
    const create=driver.create.bind(driver);
    let turns=0;
    driver.create=async input=>{
      const instance=await create(input);
      if(input.environment.SE10_REFUSED!=='1')return instance;
      const listeners=new Set();
      const onEvent=instance.adapter.onEvent.bind(instance.adapter);
      instance.adapter.onEvent=listener=>{listeners.add(listener);const off=onEvent(listener);return()=>{listeners.delete(listener);off();};};
      const emit=event=>{const full={eventId:'se10-'+Math.random().toString(36).slice(2),provider:driver.driverKind,providerInstanceId:input.instanceId,createdAt:new Date().toISOString(),...event};for(const listener of [...listeners])listener(full,undefined);};
      instance.adapter.sendTurn=async turn=>{
        const turnId='se10-turn-'+(++turns);
        setTimeout(()=>{
          emit({type:'turn.started',threadId:turn.threadId,turnId});
          // the launch error spawnCli raises when the Windows job refuses the engine (procs.ts engineContainmentError), as a driver's spawn error handler reads it
          const refused=Object.assign(new Error(ENGINE_CONTAINMENT_MESSAGE+' (job assign failed)'),{code:ENGINE_CONTAINMENT_CODE,syscall:'spawn'});
          emit({type:'runtime.error',threadId:turn.threadId,turnId,...describeSpawnFailure(refused,'fuigo.exe')});
          emit({type:'turn.completed',ok:false,stopReason:'spawn_error',threadId:turn.threadId,turnId});
        },20);
        return {turnId};
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const dir=process.env.MURAGE_DATA_DIR;
    const cfgFile=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.computer={...cfg.computer,defaultForNewBots:'off'};
    cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{SE10_REFUSED:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 180_000);
afterAll(async () => { await fixture?.close(); });

// The owner's own chat with the bot: the owner reads the engine's failure words (owner-display.ts ownerOnlyDisplay). A room's rows keep
// the shared mask for the other members' engines, so there the row reads Murage's withheld sentence on base and here alike (not SE10's).
it("SE10 a refused engine launch shows the owner a failure row that keeps its whole remedy", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Contained", modelSelection: { instanceId: INSTANCE, model: "late-1" } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Start the report." });
  let rows: string[] = [];
  await expect.poll(async () => {
    const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[];
    rows = messages.filter(message => message.role === "bot" && message.kind === "activity" && String(message.tool?.name ?? "").startsWith("error:")).map(message => String(message.tool.name));
    return rows.length;
  }, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(rows).toEqual(["error: Murage could not keep this engine under its control, so the turn did not start. Restart Murage; if it happens again, reinstall Murage."]);
}, 90_000);
