// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ferrox Labs
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// murage-releases#17: an OpenRouter model whose id starts with "~" (its "Latest"
// aliases, e.g. "DeepSeek: DeepSeek Pro Latest") is listed as a chat model of the
// saved connection, but picking it on the OpenAI-compatible engine was refused with
// "Selected provider connection is incomplete" and the bot stayed on its old model.
// The key is fake; the fixture answers only OpenRouter's catalog and refuses every
// other https request.
const ALIAS = "~deepseek/deepseek-pro-latest";
const PLAIN = "deepseek/deepseek-v4.1-flash-1017";
const FLAG = "-deepseek/flag-shaped";
const bank = JSON.stringify([{ id: "c-or", preset: "openrouter", label: "OpenRouter", enabled: true, key: "sk-or-v1-FAKE_GH17_OR_KEY", revision: "r1" }]);
const catalog = JSON.stringify({ data: [
  { id: ALIAS, name: "DeepSeek: DeepSeek Pro Latest", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] },
  { id: PLAIN, name: "DeepSeek: V4.1 Flash", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] },
  { id: FLAG, name: "Flag-shaped id", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] },
] });
let fixture: VerificationServer;
let headers: Record<string, string>;
let botId = "";
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  // The fixture's engine map holds only its own engine; the OpenAI-compatible engine is added before the server reads it.
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_MODEL_PROVIDER_CONNECTIONS: bank } as Record<string, string>, instrumentationSource: `
 import { readFileSync, writeFileSync } from 'node:fs';
 import { join } from 'node:path';
 const configFile=join(process.env.MURAGE_DATA_DIR,'config.json');
 const config=JSON.parse(readFileSync(configFile,'utf8'));
 config.instances={...config.instances,openaiCompat:{driver:'openai-compat'}};
 writeFileSync(configFile,JSON.stringify(config));
 const originalFetch=globalThis.fetch;
 globalThis.fetch=(input,init)=>{ const url=String(input instanceof Request?input.url:input);
   if(url.startsWith('https://openrouter.ai/api/v1/models')) return Promise.resolve(new Response(${JSON.stringify(catalog)},{status:200,headers:{'content-type':'application/json'}}));
   if(url.startsWith('https://')) return Promise.reject(new Error('External network blocked in gh17 fixture'));
   return originalFetch(input,init); };
` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60000);
afterAll(async () => { await fixture?.close(); });

it("an OpenRouter '~' alias listed for the connection is selectable on the OpenAI-compatible engine", async () => {
  expect((await api("POST", "/api/provider-connections/c-or/refresh", {})).status).toBe(200);
  const listed = (await api("GET", "/api/provider-connections/c-or/catalog")).body;
  const ids = JSON.stringify(listed);
  expect(ids).toContain(ALIAS);
  expect(ids).toContain(PLAIN);
  expect(ids).toContain(FLAG);
  const verification = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification");
  const bot = (await api("POST", "/api/bots", { name: "Gh17", modelSelection: { instanceId: "verification", model: verification.models.options[0].id } })).body.bot;
  // Control: a plain id on the same connection and engine is accepted, so the setup reaches the check under test.
  botId = bot.id;
  const plain = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: PLAIN, connectionId: "c-or" } });
  expect(plain.status, JSON.stringify(plain.body)).toBe(200);
  const alias = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: ALIAS, connectionId: "c-or" } });
  expect(alias.body.error ?? null).toBeNull();
  expect(alias.status).toBe(200);
  expect(alias.body.bot.modelSelection).toMatchObject({ instanceId: "openaiCompat", model: ALIAS, connectionId: "c-or" });
}, 60000);

it("a listed id that starts with '-' is still refused, so no engine reads the model as a flag", async () => {
  expect(botId).not.toBe("");
  const flag = await api("PATCH", `/api/bots/${botId}`, { modelSelection: { instanceId: "openaiCompat", model: FLAG, connectionId: "c-or" } });
  expect(flag.body.error).toBe("Selected provider connection is incomplete");
  expect(flag.status).toBe(409);
}, 60000);
