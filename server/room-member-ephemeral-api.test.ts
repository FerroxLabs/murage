import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

// q1025 U2 / U-F4: the group chat route marks each member turn roomMember, so an engine that lists its own sessions
// (Codex) keeps the room out of the owner's history. The owner's own chat turn carries no such mark.
const serverDir = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const sends = () => {
  const file = join(fixture.info.dataDir, "member-sends.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const fs=await import('node:fs');const path=await import('node:path');
    const {PiDriver}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers/pi.ts")).href)});
    const create=PiDriver.create;
    PiDriver.create=async function(input){
      const instance=await create.call(this,input);if(input.instanceId!=='memberMark')return instance;
      const adapter=instance.adapter,send=adapter.sendTurn.bind(adapter);
      adapter.sendTurn=async turn=>{
        fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'member-sends.jsonl'),JSON.stringify({threadId:turn.threadId,roomMember:turn.roomMember===true})+'\\n');
        return send(turn);
      };return instance;
    };
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memberMark={driver:'piAgent',displayName:'Member mark fixture',config:{cli:${JSON.stringify(join(serverDir, "testing/fake-pi-cli.ts"))},fullAuto:true},environment:{}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("a group chat member turn is marked roomMember and the owner's own chat turn is not", async () => {
  const made = await api("POST", "/api/bots", { name: "Marked member", modelSelection: { instanceId: "memberMark", model: "ollama-cloud/glm-5.2" } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const created = await api("POST", "/api/groups", { name: "Marked room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status).toBe(201);
  const group = created.body.group;
  expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "Hello room" })).status).toBe(202);
  await expect.poll(() => sends().filter(row => row.threadId === group.threadId).length, { timeout: 20000 }).toBeGreaterThan(0);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Hello owner chat" })).status).toBe(202);
  await expect.poll(() => sends().filter(row => row.threadId === bot.threadId).length, { timeout: 20000 }).toBeGreaterThan(0);
  expect(sends().filter(row => row.threadId === group.threadId).every(row => row.roomMember)).toBe(true);
  expect(sends().filter(row => row.threadId === bot.threadId).every(row => !row.roomMember)).toBe(true);
});
