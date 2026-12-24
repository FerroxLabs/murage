// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-browserfix B11d (ii) pin (MAIN-RULING :24531 term (a); owners: pin = q1026-browserfix, rule = MAIN; OPEN NO-OWNER none).
// The per-bot "Let use my browser" Off keeps the extension selection and the paired client on purpose. An older Murage that keeps unknown
// fields rewrites the roster; this build boots again on it. The paired client's next call must still be refused by the Off
// (client gate server/index.ts: `browserGrantOf(bot) === "off"` and the same term in authorized(), together) and no command may reach Chrome.
// Real isolated server over HTTP; the broker module is the declared fake the app-resume route test uses (records every command).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const fakeBroker = `
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
 if(url.endsWith('/browser-extension-registration.mjs'))return {format:'module',shortCircuit:true,source:"export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}"};
 if(!url.endsWith('/browser-extension-broker.ts'))return next(url,context);
 return {format:'module',shortCircuit:true,source:\`
 import {appendFileSync} from 'node:fs';
 export async function startBrowserExtensionBroker(){
  const bindings=new Map();
  return {configPath:'/fixture-only/no-native-registration',profiles:()=>[{version:1,type:'hello',profileId:'fixture_profile',browser:'chromium',extensionVersion:'1.0.2',capabilities:['scoped_cdp','durable_stop','explicit_share','manual_pause','unexpected_input_pause','engine_cdp_v1','ordered_requests_v1','app_resume_v1']}],close:async()=>{},request:async(profile,command)=>{
   appendFileSync(process.env.MURAGE_DATA_DIR+'/commands.jsonl',JSON.stringify({operation:command.operation,generation:command.generation})+String.fromCharCode(10));
   let b=bindings.get(command.bindingId);
   if(!b){b={generation:command.generation,state:'active',tabs:[{tabId:bindings.size+1,navigationEpoch:1,origin:'null',url:'about:blank'}]};bindings.set(command.bindingId,b)}
   if(command.operation==='stop'||command.operation==='pause'){b.generation++;b.state=command.operation==='stop'?'stopped':'paused'}
   return{version:1,type:'response',id:command.id,bindingId:command.bindingId,generation:command.generation,result:{...b}};
  }};
 }
 \`};
}});
`;
let fixture: VerificationServer; let headers: Record<string, string> = {}; let runtimeRoot: string; let resourcesRoot: string;
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
async function signIn() { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; }
beforeAll(async () => {
  const root = resolve(".test-tmp"); mkdirSync(root, { recursive: true });
  runtimeRoot = mkdtempSync(join(process.platform === "win32" ? tmpdir() : realpathSync("/tmp"), "mbe-b11d-"));
  resourcesRoot = mkdtempSync(join(root, "resources-")); mkdirSync(join(resourcesRoot, "browser-extension"));
  writeFileSync(join(resourcesRoot, "browser-extension", "build.json"), JSON.stringify({ version: 1, mode: "development", developmentId: "b".repeat(32) }));
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT=${JSON.stringify(runtimeRoot)};process.env.MURAGE_BROWSER_EXTENSION_RESOURCES_PATH=${JSON.stringify(resourcesRoot)};${fakeBroker}` } as never);
  await signIn();
}, 60000);
afterAll(async () => { await fixture?.close(); if (runtimeRoot) removeTempDirSync(runtimeRoot); if (resourcesRoot) removeTempDirSync(resourcesRoot); });

it("B11d (ii) step back and up again: an Off kept in a roster an older version rewrote still refuses the paired client, and nothing reaches Chrome", async () => {
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${(await api("GET", "/api/bots")).body.bots[0].id}/browser-extension`, { action: "connect" })).status).toBe(200);
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label: "Step back client", profileId: "fixture_profile" });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label: "Step back client", profileId: "fixture_profile", disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const botId: string = paired.body.botId;
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const client = { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" };
  const list = () => fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST", headers: client, body: JSON.stringify({ method: "tools/list" }) });
  // Control: before the Off the client is let in (the fixture really binds).
  expect((await list()).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${botId}`, { chrome: "off" })).status).toBe(200);

  // An older version rewrites the roster and keeps the fields it does not know (chrome: 'off' among them), and the selection.
  await fixture.stop();
  const rosterPath = join(fixture.info.dataDir, "bots.json");
  const roster = JSON.parse(readFileSync(rosterPath, "utf8").replace(/^﻿/, ""));
  const records: any[] = Array.isArray(roster) ? roster : roster.bots;
  const record = records.find(item => item.id === botId);
  expect(record).toMatchObject({ chrome: "off", useMyChrome: true, browserTransport: "extension" });
  writeFileSync(rosterPath, JSON.stringify(roster, null, 1), { mode: 0o600 });
  const commandsPath = join(fixture.info.dataDir, "commands.jsonl");
  const commandsBefore = existsSync(commandsPath) ? readFileSync(commandsPath, "utf8") : ""; expect(commandsBefore).toContain('"operation":"bind"');
  await fixture.restart(); await signIn();

  // The extension selection and the client pairing came back with it, so the only thing holding the Off is the grant term.
  expect((await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId)).toMatchObject({ chrome: "off", useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "fixture_profile" });
  const refused = await list();
  const refusal = await refused.json() as { error?: string };
  const commandsAfter = (existsSync(commandsPath) ? readFileSync(commandsPath, "utf8") : "").slice(commandsBefore.length).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).operation);
  expect({ status: refused.status, error: refusal.error, commands: commandsAfter }).toEqual({ status: 403, error: "Browser client access was revoked.", commands: [] });
}, 120000);
