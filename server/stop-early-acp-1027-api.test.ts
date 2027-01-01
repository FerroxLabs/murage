// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// STOPEARLY-1027. Stop pressed after the engine driver took the turn and before it started an engine process: no process of that turn
// exists, so there is no close to wait for. The chat is free again and takes the next message; it never stays busy with the line that
// the engine did not confirm it stopped.
// Real server, real routes, the shared ACP driver (server/drivers/acp/core.ts) with the fake engine. The one hook only makes the driver
// wait before it starts the engine; it changes no answer.
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
type Bot = { id: string; threadId: string };
const busy = async (bot: Bot) => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task.busy as boolean;
const rows = async (bot: Bot) => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
const seen = async (bot: Bot) => JSON.stringify((await rows(bot)).map(row => [row.role, row.kind, String(row.text ?? row.tool?.name ?? "").slice(0, 160)]));

beforeAll(async () => {
  chmodSync(FAKE_CLI, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const {registerHooks} = await import('node:module');
    const dir = process.env.MURAGE_DATA_DIR;
    globalThis.__holdEngineStart = async (threadId, phase) => {
      const plan = path.join(dir, 'hold-' + threadId);
      if (!fs.existsSync(plan) || fs.readFileSync(plan, 'utf8') !== phase) return;
      fs.writeFileSync(plan + '.waiting', '');
      while (!fs.existsSync(plan + '.released')) await new Promise(resolve => setTimeout(resolve, 10));
    };
    registerHooks({load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/drivers/acp/core.ts')) return loaded;
      let source = String(loaded.source);
      for (const [phase, anchor] of [['before spawn', 'fence.check("env");'], ['before prompt', 'if (state.settled) return;\\n            if (turnHalted()) { settleHalted(); return; }\\n            if (support.prePrompt)']]) {
        if (source.split(anchor).length !== 2) throw Error('engine start anchor moved: ' + phase);
        source = source.replace(anchor, 'await globalThis.__holdEngineStart(threadId, ' + JSON.stringify(phase) + '); ' + anchor);
      }
      return {...loaded, source};
    }});
    const file = path.join(dir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const environment = {FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_x.ai/mcp_initialized'};
    config.instances.early = {driver: 'grokAgent', environment, config: {cli: ${JSON.stringify(FAKE_CLI)}, fullAuto: true}};
    const login = path.join(process.env.HOME, '.fuigo', 'auth.json');
    const cli = path.join(dir,'fuigo-fixture.mjs');
    fs.mkdirSync(path.dirname(login), {recursive:true}); fs.writeFileSync(login, '{"fixture":"owner-login"}');
    fs.writeFileSync(cli, ['#!'+process.execPath,'await import('+JSON.stringify(${JSON.stringify(pathToFileURL(FAKE_CLI).href)})+');'].join(String.fromCharCode(10)),{mode:0o755});
    config.instances.fuigo = {driver:'fuigoAgent', config:{cli, fullAuto:false}, environment:{FAKE_ACP_VERSION:'fuigo 1.0.57',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_FUIGO_LOGIN:'1',FUIGO_AUTH_PATH:login}};
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

async function newBot(instanceId: string): Promise<Bot> {
  const created = await api("POST", "/api/bots", { name: "Early stop", modelSelection: { instanceId, model: instanceId === "fuigo" ? "fake-acp-model" : "fake-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}

it.each([["early", "before spawn"], ["fuigo", "before prompt"]])("STOPEARLY %s Stop %s frees the chat, and the next message is answered", async (instanceId, phase) => {
  const bot = await newBot(instanceId), hold = file("hold-" + bot.threadId);
  writeFileSync(hold, phase);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first line" })).status).toBe(202);
  await expect.poll(() => existsSync(hold + ".waiting"), { timeout: 30_000 }).toBe(true);
  expect(await busy(bot), "setup: the turn is with the driver").toBe(true);
  const stopping = api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await new Promise(resolve => setTimeout(resolve, 300));
  writeFileSync(hold + ".released", "");
  expect((await stopping).status).toBe(200);
  await expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false).catch(async () => { expect.fail(`STOPEARLY the chat stays busy after the Stop: ${await seen(bot)}`); });
  expect(await seen(bot)).not.toContain("stays busy until it does");
  expect(await seen(bot)).not.toContain("Murage couldn't start this reply");
  expect((await rows(bot)).filter(row => row.kind === "activity").map(row => row.tool?.name)).toContain("Stopped by you");
  expect((await rows(bot)).filter(row => row.kind === "error" || String(row.tool?.name ?? "").startsWith("error:"))).toEqual([]);
  const next = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "second line" });
  expect([next.status, next.body.queued ?? false], "the next message starts its own turn").toEqual([202, false]);
  // the answer hangs under the second line (the greeting and the stopped first line do not count)
  await expect.poll(async () => { const all = await rows(bot), asked = all.findIndex(row => row.role === "user" && row.text === "second line");
    return asked >= 0 && all.slice(asked + 1).some(row => row.role === "bot" && row.kind === "text" && String(row.text ?? "").trim() !== ""); }, { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false);
}, 150_000);
