// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H95 (MAIN-RULINGs :22503 and :22563, owner q1026-stopconfirm): Flux refused a turn with a bare 401 and no reason (an
// upstream provider refused; the key itself was good). The card must not send the owner to check a key nobody said was bad,
// the key stays, and the chat takes the next message at once. A key Flux itself refused is still named on the desktop.
// The Cloud home card (no key, no Flux page, Try again) is witnessed in src/components/gateway-busy-hourly-ui.test.ts: on a
// Cloud home this driver error takes the Cloud refusal branch (cloud-home/flux-credit-refusal.ts) before this line.
// Real path: POST /api/bots/:id/messages on a booted server, a Flux connection (preset flux) whose router answers a bare 401.
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { FLUX_REFUSAL_LINES } from "../shared/flux-refusal-copy.ts";

let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const task = async (botId: string, threadId: string) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.tasks?.find((entry: any) => entry.threadId === threadId);
const routerCalls = (): number => { const file = join(fixture.info.dataDir, "h95-router-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0; };

// Flux's /models names two models; chat/completions answers a bare 401 (no body, no reason) like the staging pairs, or, for
// h95-revoked, Flux's own refusal of the key itself (key_revoked).
const ROUTER_FIXTURE = `
  const h95Fs = await import('node:fs'), h95Path = await import('node:path');
  const h95Calls = h95Path.join(process.env.MURAGE_DATA_DIR, 'h95-router-calls.jsonl');
  const h95File = h95Path.join(process.env.MURAGE_DATA_DIR, 'config.json'), h95Cfg = JSON.parse(h95Fs.readFileSync(h95File, 'utf8'));
  h95Cfg.instances = {...h95Cfg.instances, openaiCompat:{driver:'openai-compat'}};
  h95Cfg.modelProviders = {bank: JSON.stringify([{id:'h95-flux', preset:'flux', label:'Flux', enabled:true, key:['sk','flux','h95','fixture'].join('-'), revision:'r1'}])};
  h95Fs.writeFileSync(h95File, JSON.stringify(h95Cfg));
  const h95Model = id => ({id, name:id, architecture:{input_modalities:['text'], output_modalities:['text']}, supported_parameters:['tools']});
  const h95Fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/^https:[/][/]([a-z]+[.])?fluxrouter[.]ai[/]/.test(raw)) return h95Fetch(input, init);
    if (raw.includes('/models')) return Promise.resolve(new Response(JSON.stringify({data:[h95Model('h95-model'), h95Model('h95-revoked')]}), {status:200, headers:{'content-type':'application/json'}}));
    if (raw.includes('/chat/completions')) {
      h95Fs.appendFileSync(h95Calls, JSON.stringify({at:Date.now()}) + String.fromCharCode(10));
      if (String(init?.body ?? '').includes('"h95-revoked"')) return Promise.resolve(new Response(JSON.stringify({error:{code:'key_revoked', message:'API key has been revoked'}}), {status:401, headers:{'content-type':'application/json'}}));
      return Promise.resolve(new Response(null, {status:401}));
    }
    return Promise.resolve(new Response('{}', {status:404, headers:{'content-type':'application/json'}}));
  };
`;

// Words that send the owner to the key, or say the key was not accepted, when Flux gave no reason.
const BLAMES_KEY = /check (the|your) (flux )?key|with this key|key (is|was) (bad|wrong|invalid|refused)|didn't accept this key|not accept this engine's key/i;
const busyRows = (thread: any[]) => thread.filter(message => message.kind === "activity" && message.tool?.busy);
const boot = (env: Record<string, string>) => async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env, instrumentationSource: ROUTER_FIXTURE });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
};
/** One owner message on a fresh bot using the Flux connection; returns the refusal's busy row once the chat is free. */
const refusedTurn = async (fluxModel: string) => {
  const bot = (await api("POST", "/api/bots", { name: `H95 ${fluxModel}`, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const selected = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: fluxModel, connectionId: "h95-flux" } });
  expect(selected.status, JSON.stringify(selected.body)).toBe(200);
  const before = routerCalls();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first message" })).status).toBe(202);
  await expect.poll(routerCalls, { timeout: 20_000 }).toBeGreaterThan(before);
  await expect.poll(async () => (await task(bot.id, bot.threadId))?.busy, { timeout: 15_000 }).toBe(false);
  await expect.poll(async () => busyRows(await messages(bot.threadId)).length, { timeout: 10_000 }).toBeGreaterThan(0);
  return { bot, row: busyRows(await messages(bot.threadId))[0] };
};

describe.skipIf(process.platform === "win32")("H95 desktop", () => {
  beforeAll(boot({}), 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("a bare Flux 401 with no reason: the row does not blame the key, the key stays, the next message runs", async () => {
    const { bot, row } = await refusedTurn("h95-model");
    // the real Flux classification ran: a bare 401 with no reason is keyRefused
    expect(row.tool.busy.reason).toBe("keyRefused");
    // the owner's row is the desktop line: no key named, next step send again / the Flux account
    expect(String(row.tool.name)).toBe(`error: ${FLUX_REFUSAL_LINES.keyRefused}`);
    expect(String(row.tool.name)).not.toMatch(BLAMES_KEY);
    expect(String(row.tool.name)).toMatch(/send it again/i);
    // the working key is neither dropped nor replaced
    const bank = (await api("GET", "/api/provider-connections")).body.connections.filter((entry: any) => entry.id === "h95-flux");
    expect(bank.map((entry: any) => [entry.enabled, entry.revision])).toEqual([[true, "r1"]]);
    // the chat is free: the next owner message reaches Flux as a new request
    const afterFirst = routerCalls();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "second message" })).status).toBe(202);
    await expect.poll(routerCalls, { timeout: 15_000 }).toBeGreaterThan(afterFirst);
  }, 90_000);

  it("a key Flux itself refused (key_revoked) is still named on the desktop", async () => {
    const { row } = await refusedTurn("h95-revoked");
    expect(row.tool.busy.reason).toBe("keyRevoked");
    expect(String(row.tool.name)).toMatch(/key/i);
  }, 90_000);
});

// Fable/Opus Medium (:22937 M1/M2, :22938 (c)): what a Cloud home owner sees for a refused Flux turn, on a booted server. A Fuigo
// engine on the Flux route (fake ACP CLI) answers session/prompt with a bare 401 after 700 ms; once the prompt is in, the server
// process becomes a Cloud home (MURAGE_CLOUD_ROLE=home, the env isCloudHome reads), so the refusal is finished as a home finishes
// it. Started as a desktop because a Cloud Fuigo spawn needs the root launcher's tmpfs, which the container has not. The turn's
// own error row is the one card (COPY :22620 Cloud line, written literally) and carries no busy facts: the busy row
// server/index.ts:17687 would append (or patch onto this row) is not reached for this refusal on a Cloud home.
const FAKE_ACP = join(process.cwd(), "server/testing/fake-acp-cli.ts");
const FUIGO_FIXTURE = `
  const h95Fs = await import('node:fs'), h95Path = await import('node:path');
  const h95Dir = process.env.MURAGE_DATA_DIR, h95Dump = h95Path.join(h95Dir, 'h95-fuigo-rpc.json');
  process.env.FLUX_API_KEY = ['sk','flux','h95','fixture'].join('-');
  const h95File = h95Path.join(h95Dir, 'config.json'), h95Cfg = JSON.parse(h95Fs.readFileSync(h95File, 'utf8'));
  h95Cfg.instances = {...h95Cfg.instances, h95fuigo:{driver:'fuigoAgent', displayName:'Fuigo', environment:{FAKE_ACP_MODE:'flux-bare:401', FAKE_ACP_RPC_DUMP:h95Dump,
    FAKE_ACP_MCP_LIST:'all:ready', FAKE_ACP_MCP_READY:'1', FAKE_ACP_MCP_READY_METHOD:'_fuigo/mcp_initialized'},
    config:{cli:${JSON.stringify(FAKE_ACP)}, fullAuto:false}}};
  h95Fs.writeFileSync(h95File, JSON.stringify(h95Cfg));
  const h95Flip = setInterval(() => {
    if (h95Fs.existsSync(h95Dump) && h95Fs.readFileSync(h95Dump, 'utf8').includes('session/prompt')) { process.env.MURAGE_CLOUD_ROLE = 'home'; clearInterval(h95Flip); }
  }, 20);
  h95Flip.unref();
`;
describe.skipIf(process.platform === "win32")("H95 Cloud home refused Fuigo turn", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: FUIGO_FIXTURE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("a bare Flux 401 with no reason: one error row, the Cloud line, no key and no Flux page", async () => {
    const bot = (await api("POST", "/api/bots", { name: "H95 Fuigo", modelSelection: { instanceId: "h95fuigo", model: "flux-auto" } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first message" })).status).toBe(202);
    const errorRows = (thread: any[]) => thread.filter(message => message.role === "bot" && String(message.tool?.name ?? "").startsWith("error:"));
    await expect.poll(async () => errorRows(await messages(bot.threadId)).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 1_500)); // a second card would land right after the first
    const rows = errorRows(await messages(bot.threadId));
    expect(rows.map(row => String(row.tool.name))).toEqual(["error: The AI service refused this request and didn't say why. Your message is kept. Try again."]);
    // no busy facts: putGatewayBusyRow (server/index.ts:17678) neither appended its row nor patched busy onto this one
    expect(rows[0].tool.busy).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/fluxrouter\.ai|check (the|your) (flux )?key|with this key/i);
  }, 90_000);
});
