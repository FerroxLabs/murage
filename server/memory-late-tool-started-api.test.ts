// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OPENAI-TOOLS-109 rev 5, H1: a turn that already started a tool and is then refused over memory at a later submission (openai-chat
// submits once per round, so the fence runs again after a tool call) is never rebuilt: a rebuild would repeat the steps it already
// dispatched. It ends with the card, on a direct turn (toolStartedTurns) and on a room member's turn (its own subscriber flag) alike.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { OUTSIDE_INPUT_REFUSED_LINE } from "../shared/resend-offer.ts";

let fixture: VerificationServer, dump: string, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok).toBe(true);
  return await response.json() as any;
};
const rows = () => existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

describe.skipIf(process.platform === "win32")("memory refusal at a late submission after a tool started", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const dump=path.join(process.env.MURAGE_DATA_DIR,'tool-dump');
      const driver=makeLateTerminalDriver();
      BUILT_IN_DRIVERS.push({...driver,async create(input){
        const instance=await driver.create(input);
        instance.adapter.onEvent(event=>{
          if(event.type==='turn.completed')fs.appendFileSync(dump,JSON.stringify({terminal:true,turnId:event.turnId,threadId:event.threadId})+'\\n');
        });
        return instance;
      }});
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const id of ['webhook','room','webhook-teardown','owner']){
        cfg.instances[id]={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_TOOL_FIRST:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'tool-gate-'+id),FAKE_LATE_DUMP:dump}};
        if(id==='webhook-teardown')cfg.instances[id].environment.FAKE_LATE_TEARDOWN='1';
      }
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    dump = join(fixture.info.dataDir, "tool-dump");
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  // teardown: the engine ends a turn by closing its child (awaitTurnTeardown), so the direct release runs after the terminal fold
  // forgot the turn's tool flag; the flag must already be read (Astra code-r1 H1).
  // MAIN's owner-send ruling (db432d6b74) still fences outside input. :25280 uses the live webhook route for direct refusal fixtures.
  for (const [route, teardown] of [["webhook", false], ["room", false], ["webhook", true], ["owner", false]] as const) it(
    `${route}${teardown ? " (awaited teardown)" : ""}: ${route === "owner" ? "the owner turn is written once after the section edit" : "the refused turn is carded once and never dispatched again"}`, async () => {
    const room = route === "room";
    const instanceId = teardown ? "webhook-teardown" : route;
    const gate = join(fixture.info.dataDir, `tool-gate-${instanceId}`);
    for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true });
    const bot = (await api("POST", "/api/bots", { name: `Tool first ${route}${teardown ? " teardown" : ""}`, modelSelection: { instanceId, model: "late-1" } })).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const group = room ? (await api("POST", "/api/groups", { name: "Tool first room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group : undefined;
    let threadId: string = group?.threadId ?? bot.threadId;
    if (route === "webhook") {
      const { webhook } = await api("POST", "/api/webhooks", { name: "Fixture hook", botId: bot.id, prompt: "write the file", runOn: "ember" });
      const { runId } = await api("POST", `/api/webhooks/${webhook.id}/test`, {});
      const runThread = async (): Promise<string | undefined> => (await api("GET", "/api/routines")).runs.find((run: { id: string }) => run.id === runId)?.threadId;
      await expect.poll(runThread, { timeout: 15000 }).toEqual(expect.any(String));
      threadId = (await runThread())!;
    } else {
      await api("POST", room ? `/api/groups/${group.id}/messages` : `/api/bots/${bot.id}/messages`, { threadId, text: "write the file" });
    }
    // the id is back, the tool ran on the gate's release, and the next write is refused: the revoke lands now
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 15000 }).toBe(true);
    await api("PATCH", `/api/bots/${bot.id}`, { section: "Revoke after the tool" });
    writeFileSync(gate, "");
    const messages = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[]);
    const card = (message: any) => route === "webhook"
      ? message.tool?.name === `error: ${OUTSIDE_INPUT_REFUSED_LINE}`
      : /(?:could not|couldn't) start this reply/.test(`${message.text ?? ""} ${message.tool?.name ?? ""}`);
    const reply = (message: any) => message.role === "bot" && message.kind === "text" && message.text === "Hello from late";
    const dispatches = () => rows().filter(row => row.threadId === threadId && !row.prompt && !row.tool && !row.terminal);
    await expect.poll(() => rows().some(row => row.threadId === threadId && row.terminal && row.turnId === dispatches()[0]?.turnId), { timeout: 20000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const mine = rows().filter(row => row.threadId === threadId);
    expect(dispatches()).toHaveLength(1);
    expect(mine.filter(row => row.tool)).toHaveLength(1);
    expect(mine.filter(row => row.prompt)).toHaveLength(route === "owner" ? 1 : 0);
    expect(existsSync(`${gate}.waiting`)).toBe(false);
    const all = await messages();
    expect(all.filter(card)).toHaveLength(route === "owner" ? 0 : 1);
    expect(all.filter(reply)).toHaveLength(route === "owner" ? 1 : 0);
    // the raw code never reaches the person (what they read: the text and the card line)
    expect(all.some(message => /MEMORY_CONTEXT_REVOKED|submission_refused/.test(`${message.text ?? ""} ${message.tool?.name ?? ""}`))).toBe(false);
  }, 60000);
});
