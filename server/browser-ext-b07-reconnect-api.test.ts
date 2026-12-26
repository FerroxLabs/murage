// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 LEDGER B07, paired half ("clears on its own"), on the production reconnect path: a real server over HTTP with the fake
// Claude CLI, its REAL extension broker on its own Unix socket, and Chrome's side played through the REAL native host
// (electron/browser-extension-host.mjs runNativeHost: challenge, token proof, hello). The client's bot holds a task in Chrome;
// Chrome goes away (the native host disconnects); the owner moves the bot to its own browser, so the release waits for Chrome's
// stop. Chrome comes back: a NEW native host connects and says hello. With no turn, no Retry and no restart the release must clear,
// and the stop must have reached Chrome over that new connection. Entry points: PATCH /api/bots/:id (browserChoice) and the
// broker socket (browser-extension-broker.ts onConnection -> onHello). Declared fakes, none of them the thing under test: the
// fake Claude CLI, the native-messaging registration (no Chrome install in the container) and the extension's answers behind the
// native host (a binding map: bind, stop, anything else answers the task as it is).
// Owners: this witness = q1026-browser-ext; broker = browser-extension-broker.ts owners; rulings = MAIN.
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { runNativeHost, readHostConfig, FrameDecoder, encodeFrame } from "../electron/browser-extension-host.mjs";

// The broker socket must stay under the 100-byte Unix limit: a short runtime root outside the fixture's data dir.
const runtimeRoot = mkdtempSync(join(process.platform === "win32" ? tmpdir() : realpathSync("/tmp"), "b07r-"));
const instrumentation = `
const { registerHooks } = await import('node:module');
process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT = ${JSON.stringify(runtimeRoot)};
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-extension-registration.mjs')) return { format: 'module', shortCircuit: true, source: "export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}" };
  return nextLoad(url, context);
} });
`;
const PROFILE = "fixture_profile";
const CAPABILITIES = ["scoped_cdp", "durable_stop", "explicit_share", "manual_pause", "unexpected_input_pause", "engine_cdp_v1", "ordered_requests_v1"];

/** Chrome's tasks outlive one native-host connection, as in the real extension. */
const chromeTasks = new Map<string, { generation: number; state: string; tabs: { tabId: number; navigationEpoch: number; origin: string; url: string }[] }>();
type Chrome = { received: string[]; stop: () => void };
/** One connection of the extension: the real native host on the broker's socket, with the extension's answers behind it. */
function connectChrome(): Chrome {
  const config = readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("native-host.json"));
  if (!config) throw new Error("the broker never wrote its native host config");
  const input = new PassThrough(), output = new PassThrough(), received: string[] = [];
  const decoder = new FrameDecoder((value: any) => {
    if (value?.type !== "command") return;
    received.push(`${value.bindingId} ${value.operation}`);
    let task = chromeTasks.get(value.bindingId);
    if (!task) { task = { generation: 1, state: "active", tabs: [{ tabId: chromeTasks.size + 1, navigationEpoch: 1, origin: "null", url: "about:blank" }] }; chromeTasks.set(value.bindingId, task); }
    if (value.operation === "stop") { task.generation++; task.state = "stopped"; }
    input.write(encodeFrame({ version: 1, type: "response", id: value.id, bindingId: value.bindingId, generation: value.generation, result: structuredClone(task) }));
  });
  output.on("data", (chunk: Buffer) => decoder.push(chunk));
  const host = runNativeHost({ input, output, config: readHostConfig(join(runtimeRoot, config)) });
  input.write(encodeFrame({ version: 1, type: "hello", profileId: PROFILE, browser: "chrome", extensionVersion: "1", capabilities: CAPABILITIES }));
  return { received, stop: () => host.stop() };
}

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const liveBot = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id);
const botBindings = async (id: string) => ((await api("GET", `/api/bots/${id}/browser-extension`)).body.bindings as any[] ?? []).filter((b) => b.botId === id);
const profiles = async (id: string) => ((await api("GET", `/api/bots/${id}/browser-extension`)).body.profiles as any[] ?? []).map((p) => p.profileId);

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 19_601, span: 200 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);
afterAll(async () => { await fixture?.close(); rmSync(runtimeRoot, { recursive: true, force: true }); });

it("B07 Chrome comes back through the real broker after the owner moved a client's bot off it: the release clears on its own", async () => {
  const created = await api("POST", "/api/bots", { name: "Reconnect connect fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const connector = created.body.bot;
  expect((await api("POST", `/api/bots/${connector.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await expect.poll(() => readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).some((n) => n.endsWith("native-host.json")), { timeout: 15_000 }).toBe(true);
  let chrome = connectChrome();
  await expect.poll(() => profiles(connector.id), { timeout: 10_000 }).toContain(PROFILE);
  // A paired client's bot, holding a task in Chrome (its first browser call binds it).
  expect((await api("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true })).status).toBe(200);
  const label = "Reconnect client fixture";
  const preview = await api("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: PROFILE });
  const paired = await api("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: PROFILE, disclosureKey: preview.body.disclosure?.disclosureKey });
  expect(paired.status, JSON.stringify(paired.body)).toBe(201);
  const saved = JSON.parse(readFileSync(paired.body.config.mcpServers["murage-browser"].env.MURAGE_BROWSER_MCP_CONFIG, "utf8"));
  const botId = paired.body.botId as string;
  await fetch(fixture.info.url + "/api/browser-extension/mcp", { method: "POST",
    headers: { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId, "content-type": "application/json" },
    body: JSON.stringify({ method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) });
  const [task] = await botBindings(botId);
  expect(task?.state, "the client's first browser call bound no task in Chrome").toBe("active");
  // Chrome goes away: the native host disconnects.
  chrome.stop();
  await expect.poll(async () => (await botBindings(botId)).map((b) => b.state), { timeout: 10_000 }).toEqual(["offline"]);
  const choice = await api("GET", `/api/bots/${botId}/browser-choice/preview?mode=builtin`);
  expect(choice.status, JSON.stringify(choice.body)).toBe(200);
  const moved = await api("PATCH", `/api/bots/${botId}`, { browserChoice: { mode: "builtin", baseRevision: choice.body.baseRevision, disclosureKey: choice.body.disclosure.disclosureKey } });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect((await liveBot(botId)).browserRelease, "the release was reported done though Chrome never acknowledged the stop").toBeDefined();
  // Chrome comes back: a new native host connection says hello for the same profile.
  chrome = connectChrome();
  try {
    await expect.poll(() => profiles(connector.id), { timeout: 10_000, message: "the broker never accepted the hello of Chrome's new connection" }).toContain(PROFILE);
    await expect.poll(async () => (await liveBot(botId)).browserRelease, { timeout: 15_000, message: "Chrome came back through the broker and the release stayed pending" }).toBeUndefined();
    expect(chrome.received, "the release cleared with no stop reaching Chrome over the new connection").toContain(`${task.bindingId} stop`);
  } finally { chrome.stop(); }
}, 120_000);
