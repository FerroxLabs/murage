// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { pickerModels, type PickerEngine } from "../src/lib/provider-model-picker.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { stepPurpose } from "./cloud-request-auth.ts";
import { isRetiredFluxModel } from "../shared/flux-models.ts";
import type { PublicProviderConnection } from "../shared/provider-connections.ts";

const origin = "https://home.example.test";
const free = ["flux-auto", "flux-fast"];
const paid = [...free, "flux-standard", "flux-reasoning", "flux-pinned-claude-opus-5-5"];
// The pinned aliases in the reviewed H145 source, served by the isolated router fixture.
const paidCatalog = [...free, "flux-standard", "flux-reasoning",
  "flux-pinned-claude-opus-5-5", "flux-pinned-claude-sonnet-5-5", "flux-pinned-claude-sonnet-5", "flux-pinned-gpt-6-2-sol",
  "flux-pinned-gpt-6-1-sol", "flux-pinned-gpt-6-1-terra", "flux-pinned-gpt-6-sol", "flux-pinned-gpt-6-luna", "flux-pinned-grok-4-7",
  "flux-pinned-claude-opus", "flux-pinned-claude-opus-4-6", "flux-pinned-claude-sonnet", "flux-pinned-claude-haiku",
  "flux-pinned-claude-haiku-5-5", "flux-pinned-gpt-5", "flux-pinned-gpt-5-5", "flux-pinned-gpt-5-mini", "flux-pinned-gpt-5-nano",
  "flux-pinned-gpt-oss-120b", "flux-pinned-deepseek-flash", "flux-pinned-deepseek-v4", "flux-pinned-deepseek-v4-pro",
  "flux-pinned-deepseek-v4-flash", "flux-pinned-deepseek-v4-flash-vision-exp", "flux-pinned-deepseek-flash-turbo",
  "flux-pinned-deepseek-flash-max", "flux-pinned-gemini-3-1-pro", "flux-pinned-gemini-3-1-flash-lite", "flux-pinned-gemini-3-flash",
  "flux-pinned-grok-4", "flux-pinned-grok-4-3", "flux-pinned-grok-4-fast-reasoning", "flux-pinned-grok-4-fast-non-reasoning",
  "flux-pinned-kimi-k2-6", "flux-pinned-kimi-k2-5", "flux-pinned-qwen-plus", "flux-pinned-mistral-large", "flux-pinned-mistral-medium",
  "flux-pinned-mistral-small", "flux-pinned-codestral", "flux-pinned-nova-pro", "flux-pinned-nova-lite", "flux-pinned-sonar-pro",
  "flux-pinned-sonar-reasoning-pro", "flux-pinned-sonar", "flux-pinned-claude-opus-4-8", "flux-pinned-claude-opus-5",
  "flux-pinned-claude-fable-5", "flux-pinned-claude-fable-5-1", "flux-pinned-claude-fable-5-2", "flux-pinned-gemini-3-5-flash",
  "flux-pinned-gemini-3-6-flash", "flux-pinned-gemini-3-7-flash", "flux-pinned-gemini-3-8-flash", "flux-pinned-gemini-4-argon",
  "flux-pinned-gemini-4-carbon", "flux-pinned-gemini-4-hydrogen", "flux-pinned-gemini-4-neon", "flux-pinned-glm-5-2",
  "flux-pinned-glm-5-3", "flux-pinned-glm-5-3-flash", "flux-pinned-glm-5-3-flashx", "flux-pinned-qwen3-7-plus", "flux-pinned-glm-4-5-air",
  "flux-pinned-kimi-k2-7-code", "flux-pinned-kimi-k3-1", "flux-pinned-kimi-k3-1-highspeed", "flux-pinned-kimi-k3",
  "flux-pinned-gpt-5-6-sol", "flux-pinned-gpt-6-astra", "flux-pinned-gpt-6-2-astra", "flux-pinned-gpt-6-3-astra",
  "flux-pinned-gpt-5-6-terra", "flux-pinned-gpt-5-6-luna", "flux-pinned-grok-4-5", "flux-pinned-grok-4-6", "flux-pinned-qwen3-8-max",
  "flux-pinned-minimax-m4", "flux-pinned-glm-5-4", "flux-pinned-qwen4-max", "flux-pinned-deepseek-v4-1-flash", "flux-pinned-ergo-1-0",
  "flux-pinned-minimax-m3", "flux-pinned-minimax-m3-1-flash", "flux-pinned-qwen3-8-flash", "flux-pinned-gemini-3-5-flash-lite",
  "flux-pinned-minimax-m2-7", "flux-pinned-grok-4-20-reasoning", "flux-pinned-grok-4-20-non-reasoning", "flux-pinned-qwen3-max",
  "flux-pinned-qwen3-coder-plus", "flux-pinned-glm-5-1", "flux-pinned-kimi-k2-7-code-highspeed", "flux-pinned-devstral-medium",
];
let home: VerificationServer | undefined;
let headers: Record<string, string>;
let factor: { deviceId: string; key: KeyObject };
afterEach(async () => { await home?.close(); home = undefined; });

async function api(method: string, path: string, body?: unknown, proof?: string) {
  const response = await fetch(home!.info.url + path, { method, headers: { "content-type": "application/json", ...headers, ...(proof ? { "x-murage-step-up": proof } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

async function boot(cloud: boolean, catalog: readonly string[], allowed: string[]) {
  home = await launchVerificationServer({}, undefined, {
    ...(cloud ? { cloud: { publicOrigin: origin, bootstrapSecret: randomUUID() } } : {}),
    readyTimeoutMs: 60_000,
    instrumentationSource: `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';
      import { registerHooks } from 'node:module';
      const configPath = join(process.env.MURAGE_DATA_DIR, 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      config.instances.openaiCompat = { driver: 'openai-compat' };
      const key = ['sk', 'flux', ${cloud ? "'home'," : ""} 'fixture'.repeat(4)].join('-');
      if (!${cloud}) config.flux = { apiKey: key };
      writeFileSync(configPath, JSON.stringify(config));
      if (${cloud}) {
        const { installVerificationControl } = await import(pathToFileURL(join(process.cwd(), 'server/cloud-home/control-state-verification.fixture.mjs')).href);
        installVerificationControl(${JSON.stringify(origin)});
        const { updateServerCredentials } = await import(pathToFileURL(join(process.cwd(), 'server/cloud-home/server-secrets.ts')).href);
        updateServerCredentials({fluxApiKey:key});
        // Replace the external status transport with the same isolated router fixture as /models and /chat.
        registerHooks({load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith('/server/cloud-home/flux-home-gate.ts')) return loaded;
          const source = String(loaded.source);
          const anchor = 'options.fetch ?? ipv4Fetch';
          if (source.split(anchor).length !== 2) throw new Error('Flux fixture transport changed');
          return { ...loaded, source: source.replace(anchor, 'options.fetch ?? globalThis.fetch') };
        }});
      }
      delete process.env.MURAGE_MEMCORE;
      const { database } = await import(pathToFileURL(join(process.cwd(), 'server/database.ts')).href);
      database().prepare("UPDATE memory_meta SET mode='off', policy_revision=1 WHERE id=1").run();
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url.hostname !== 'api.fluxrouter.ai') return realFetch(input, init);
        if (url.pathname === '/v1/cloud-home/status') return Response.json({state:'ok', paused:false, message:null});
        if (url.pathname === '/key/info') return Response.json({info:{blocked:false}});
        if (url.pathname === '/v1/models') {
          const partialPath = join(process.env.MURAGE_DATA_DIR, 'partial-catalog');
          const partial = existsSync(partialPath) ? readFileSync(partialPath, 'utf8') : '';
          if (partial === 'failed') return Response.json({}, {status:503});
          const ids = partial ? ${JSON.stringify(free)} : existsSync(join(process.env.MURAGE_DATA_DIR, 'paid-catalog')) ? ${JSON.stringify(allowed)} : ${JSON.stringify(catalog)};
          const data = ids.map(id => ({id, capability:'chat', architecture:{output_modalities:['text']}}));
          return Response.json({data, ...(partial === 'has_more' ? {has_more:true} : {})}, {status:partial === '206' ? 206 : 200});
        }
        if (url.pathname === '/v1/chat/completions') {
          const {model} = JSON.parse(String(init?.body));
          if (!${JSON.stringify(allowed)}.includes(model)) return Response.json({error:{code:'premium_locked'}}, {status:402});
          const frame = JSON.stringify({choices:[{delta:{content:'fixture reply ' + model}, finish_reason:'stop'}]});
          return new Response('data: ' + frame + '\\n\\ndata: [DONE]\\n\\n', {headers:{'content-type':'text/event-stream'}});
        }
        return Response.json({}, {status:404});
      };
    `,
  }).catch(error => {
    const log = /see (\S+\.log)/.exec(String(error));
    if (log) console.error(readFileSync(log[1]!, "utf8").split("\n").filter(line => /Error:|^    at |^SyntaxError|^TypeError/.test(line)).slice(0, 16).join("\n"));
    throw error;
  });
  if (cloud) {
    const db = new DatabaseSync(join(home.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const device = randomUUID();
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const key = publicKey.export({ type: "spki", format: "pem" }).toString();
      factor = { deviceId: device, key: privateKey };
      db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
      db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
        .run(device, "fixture-owner", "owner-desktop", key, key, Date.now(), Date.now());
      headers = { host: new URL(origin).host, origin, authorization: `Bearer ${new CloudSessions(db, undefined, origin).issue(device).accessToken}` };
      await expect.poll(() => db.prepare("SELECT 1 FROM cloud_meta WHERE key='lease-hold'").get(), { timeout: 10_000 }).toBeUndefined();
    } finally { db.close(); }
  } else {
    const secret = await (await fetch(home.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
  }
  const memory = new DatabaseSync(join(home.info.dataDir, "messages.db"), { readOnly: true });
  try { expect(memory.prepare("SELECT mode FROM memory_meta WHERE id=1").get()).toEqual({ mode: "off" }); }
  finally { memory.close(); }
  // Opening the picker refreshes the Cloud catalog. The background refresh has a staggered start.
  if (cloud) expect((await api("GET", "/api/provider-connections")).status).toBe(200);
  await expect.poll(async () => {
    const response = await api("GET", "/api/provider-connections/legacy-flux/catalog");
    return { status: response.status, models: response.body.models?.map((row: { id: string }) => row.id).sort() };
  }, { timeout: 10_000 }).toEqual({ status: 200, models: [...catalog].sort() });
}

const selection = (model: string) => ({ instanceId: "openaiCompat", connectionId: "legacy-flux", model });
async function picker() {
  const fleet = await api("GET", "/api/instances");
  expect(fleet.status).toBe(200);
  const connections = await api("GET", "/api/provider-connections");
  expect(connections.status).toBe(200);
  const engine = (fleet.body.instances as PickerEngine[]).find(row => row.instanceId === "openaiCompat");
  expect(engine).toBeDefined();
  return pickerModels(engine!, connections.body.connections as PublicProviderConnection[])
    .filter(row => row.selection.connectionId === "legacy-flux").map(row => row.selection.model).sort();
}
/** The home's own fetched Flux list, which the Continuity page reads to tell a paid plan (ContinuityBlock.tsx CloudContinuityBlock). */
async function fetchedCatalog() {
  const connections = await api("GET", "/api/provider-connections");
  expect(connections.status).toBe(200);
  const flux = (connections.body.connections as PublicProviderConnection[]).find(row => row.id === "legacy-flux");
  return flux?.catalog.models.map(row => row.id).sort();
}

// The picker lists every shipped tier and pin on every plan (H145, shared/flux-models.ts), so these rows read the fetched list.
it.each([["complete", paid], ["stale free list", free]] as const)("paid Cloud home fetches its paid list over a %s catalog", async (_name, catalog) => {
  await boot(true, catalog, paid);
  writeFileSync(join(home!.info.dataDir, "paid-catalog"), "");
  expect(await fetchedCatalog()).toEqual([...paid].sort());
  expect(await picker()).toEqual(expect.arrayContaining(paid));
}, 90_000);

it.each([["Cloud without a paid plan", true], ["desktop with its own key", false]] as const)("%s keeps its fetched free list", async (_name, cloud) => {
  await boot(cloud, free, cloud ? free : paid);
  if (!cloud) writeFileSync(join(home!.info.dataDir, "paid-catalog"), "");
  expect(await fetchedCatalog()).toEqual([...free].sort());
}, 90_000);

it.each(paid)("paid Cloud admits %s with a stale list and gets its reply", async model => {
  await boot(true, free, paid);
  const bot = await api("POST", "/api/bots", { name: "Fixture bot", modelSelection: selection("flux-fast"), computer: "off", browser: false, composio: false });
  expect(bot.status, JSON.stringify(bot.body.error)).toBe(201);
  const { id, threadId } = bot.body.bot;
  writeFileSync(join(home!.info.dataDir, "paid-catalog"), "");
  await api("GET", "/api/provider-connections");
  const picked = await api("PATCH", `/api/bots/${id}`, { modelSelection: selection(model), requireAvailableModel: true });
  expect(picked.status, JSON.stringify(picked.body.error)).toBe(200);
  expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: "Use the selected model" })).status).toBe(202);
  await expect.poll(async () => {
    const { body } = await api("GET", `/api/threads/${threadId}/messages?limit=100`);
    return body.messages?.some((row: { text?: string }) => row.text === `fixture reply ${model}`);
  }, { timeout: 30_000 }).toBe(true);
}, 90_000);


it("selects and routes all paid model IDs on a Cloud bot and its chat after the catalog changes", async () => {
  await boot(true, free, paidCatalog);
  const bot = await api("POST", "/api/bots", { name: "Fixture bot", modelSelection: selection("flux-fast"), computer: "off", browser: false, composio: false });
  expect(bot.status, JSON.stringify(bot.body.error)).toBe(201);
  const { id, threadId } = bot.body.bot;
  writeFileSync(join(home!.info.dataDir, "paid-catalog"), "");
  // r245: a pin Flux is retiring is no longer offered, though the fetched list still names it; a saved pick of one still routes below.
  expect(await picker()).toEqual(paidCatalog.filter(model => !isRetiredFluxModel(model)).sort());

  for (const model of paidCatalog) {
    const botPick = await api("PATCH", `/api/bots/${id}`, { modelSelection: selection(model), settingsScope: "defaults" });
    expect(botPick.status, `${model}: ${JSON.stringify(botPick.body.error)}`).toBe(200);
    expect(botPick.body.bot.modelSelection).toMatchObject(selection(model));
    const chatPick = await api("PATCH", `/api/bots/${id}/tasks/${threadId}`, { modelSelection: selection(model) });
    expect(chatPick.status, `${model}: ${JSON.stringify(chatPick.body.error)}`).toBe(200);
    expect(chatPick.body.task.modelSelection).toMatchObject(selection(model));
    const continuity = await api("PATCH", `/api/bots/${id}`, { continuity: true, continuityOptions: { reflect: true, reflectModel: model } });
    expect(continuity.status, `${model}: ${JSON.stringify(continuity.body.error)}`).toBe(200);
    expect(continuity.body.bot.continuityOptions).toMatchObject({ reflectModel: model });
    expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: "Use the selected model" })).status, model).toBe(202);
    await expect.poll(async () => {
      const messages = (await api("GET", `/api/threads/${threadId}/messages?limit=20`)).body.messages;
      const roster = (await api("GET", "/api/bots?messages=0")).body.bots;
      const task = roster.find((row: { id: string }) => row.id === id)?.tasks.find((row: { threadId: string }) => row.threadId === threadId);
      return task?.busy === false && messages.some((row: { text?: string }) => row.text === `fixture reply ${model}`);
    }, { timeout: 30_000 }).toBe(true);
  }
}, 90_000);


it.each(["206", "has_more", "failed"])("keeps the paid Cloud list when revalidation returns %s", async partial => {
  await boot(true, paid, paid);
  writeFileSync(join(home!.info.dataDir, "partial-catalog"), partial);
  const path = "/api/provider-connections/legacy-flux/refresh";
  const body = {};
  const purpose = stepPurpose("POST", path, body);
  const issued = await api("POST", "/api/cloud/challenge", { deviceId: factor.deviceId, purpose });
  expect(issued.status, JSON.stringify(issued.body.error)).toBe(200);
  const at = Date.now();
  const { challenge, environmentId } = issued.body;
  const message = `murage:${environmentId}:${factor.deviceId}:${purpose}:${challenge}:${at}`;
  const signature = sign(null, Buffer.from(message), factor.key).toString("base64url");
  const proof = Buffer.from(JSON.stringify({ challenge, at, signature })).toString("base64url");
  const refreshed = await api("POST", path, body, proof);
  expect(refreshed.status, JSON.stringify(refreshed.body.error)).toBe(200);
  expect(refreshed.body.models.map((row: { id: string }) => row.id).sort()).toEqual([...paid].sort());
  expect(await fetchedCatalog()).toEqual([...paid].sort());
}, 90_000);
