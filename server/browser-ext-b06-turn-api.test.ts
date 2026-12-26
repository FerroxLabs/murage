// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 LEDGER B06 ("one-click Install, then Authorize connection"), turn half, closing the PRECHECK High 1 on q1026-browser-ui
// 039de9df21: an OWNER MESSAGE to a bot whose mode is Murage for Chrome but whose owner never pressed Authorize connection, while
// exactly one Chrome profile is online, must not run in that profile. Turn admission answers browser_extension_setup_required, no
// task is bound in Chrome and no profile is stored. Before the fix, the lone profile online was taken for the turn
// (browser-extension-integration.ts bind). Entry points: POST /api/bots/:id/messages (owner turn, browserIntegration admission) and
// the broker socket (browser-extension-broker.ts onConnection -> onHello) through the REAL native host
// (electron/browser-extension-host.mjs runNativeHost). Declared fakes, none of them the thing under test: the fake Claude CLI, the
// native-messaging registration (no Chrome install in the container) and the extension's answers behind the native host.
// Owners: this witness + browser-extension-integration.ts = q1026-browser-ext; Browser tab = q1026-browser-ui; rulings = MAIN.
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { runNativeHost, readHostConfig, FrameDecoder, encodeFrame } from "../electron/browser-extension-host.mjs";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

// The broker socket must stay under the 100-byte Unix limit: a short runtime root outside the fixture's data dir.
const runtimeRoot = mkdtempSync(join(process.platform === "win32" ? tmpdir() : realpathSync("/tmp"), "b06t-"));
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

/** One connection of the extension: the real native host on the broker's socket, answering every command as an active task. */
function connectChrome() {
  const config = readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("native-host.json"));
  if (!config) throw new Error("the broker never wrote its native host config");
  const input = new PassThrough(), output = new PassThrough(), received: string[] = [];
  const decoder = new FrameDecoder((value: any) => {
    if (value?.type !== "command") return;
    received.push(`${value.bindingId} ${value.operation}`);
    input.write(encodeFrame({ version: 1, type: "response", id: value.id, bindingId: value.bindingId, generation: value.generation,
      result: { generation: value.generation ?? 1, state: "active", tabs: [{ tabId: 1, navigationEpoch: 1, origin: "null", url: "about:blank" }] } }));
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
const extension = async (id: string) => (await api("GET", `/api/bots/${id}/browser-extension`)).body;
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };

/** One owner message, returned once the provider turn started and the task is idle again. */
const ownerTurn = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000, message: "the owner turn never reached the engine" }).toBe(true);
  await expect.poll(async () => (await liveBot(bot.id)).tasks.find((t: any) => t.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
};

beforeAll(async () => {
  // Every engine turn writes the dump, not only a process's first: since 272290bc9a the unauthorized turn mounts the owner's browser
  // (not connected), so the authorized turn after it has the same mount and runs on that warm engine instead of a new one.
  fixture = await launchVerificationServer({}, undefined, { env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" }, instrumentationSource: instrumentation, portRange: { from: 19_801, span: 150 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);
afterAll(async () => { await fixture?.close(); rmSync(runtimeRoot, { recursive: true, force: true }); });

it("B06 an owner message to a mode-3 bot that was never authorized does not run in the one Chrome profile online", async () => {
  const created = await api("POST", "/api/bots", { name: "Authorize first fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status).toBe(200);
  // The extension is installed and Chrome says hello with one profile (Install done; Authorize connection never pressed).
  expect((await api("POST", `/api/bots/${bot.id}/browser-extension`, { action: "connect" })).status).toBe(200);
  await expect.poll(() => readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).some((n) => n.endsWith("native-host.json")), { timeout: 15_000 }).toBe(true);
  const chrome = connectChrome();
  try {
    await expect.poll(async () => ((await extension(bot.id)).profiles ?? []).map((p: any) => p.profileId), { timeout: 10_000 }).toEqual([PROFILE]);
    // The owner picks the 'Murage for Chrome' tile, which names no profile (q1026-browser-ui BrowsesWith).
    const preview = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const chosen = await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-extension", baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } });
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect((await liveBot(bot.id)).browserExtensionProfileId, "setup: the tile itself stored a profile").toBeUndefined();
    // The owner's message: one turn, admitted through the bot's browser check.
    await ownerTurn(bot, "look up the opening hours on the shop site");
    const bindings = ((await extension(bot.id)).bindings as any[] ?? []).filter((b) => b.botId === bot.id);
    expect({ bindings: bindings.map((b) => b.state), commands: chrome.received },
      "the turn ran in the lone Chrome profile before the owner pressed Authorize connection").toEqual({ bindings: [], commands: [] });
    expect((await liveBot(bot.id)).browserExtensionProfileId, "the turn stored the lone profile as the bot's pairing").toBeUndefined();
    // Control, same bot and Chrome: once the owner presses Authorize connection (the revision-checked choice naming the profile,
    // q1026-browser-ui), the next owner turn does run in that profile. A turn that never reached the extension cannot pass this.
    const authorize = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension&profile=${PROFILE}`);
    expect(authorize.status, JSON.stringify(authorize.body)).toBe(200);
    const authorized = await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-extension", profile: PROFILE, baseRevision: authorize.body.baseRevision, disclosureKey: authorize.body.disclosure.disclosureKey } });
    expect(authorized.status, JSON.stringify(authorized.body)).toBe(200);
    await ownerTurn(bot, "and now the opening hours of the museum");
    // The engine that ran this turn holds the owner's-browser tools for this conversation (a turn admitted without them binds nothing it can use).
    const mounted = Object.values(dump()?.mcpConfig?.mcpServers ?? {}).some((m: any) => m.args?.some((a: string) => a.includes("unified-browser")) && m.env?.MURAGE_THREAD_ID === bot.threadId);
    expect(mounted, "control: the authorized owner turn ran without the owner's browser tools").toBe(true);
    const after = ((await extension(bot.id)).bindings as any[] ?? []).filter((b) => b.botId === bot.id);
    expect({ bindings: after.map((b) => b.state), bound: chrome.received.some((c) => c.endsWith(" bind")) },
      "control: after Authorize connection the owner turn still did not run in the authorized profile").toEqual({ bindings: ["active"], bound: true });
  } finally { chrome.stop(); }
}, 120_000);

it("B06 the desktop panel reconnects a saved pairing after a server restart", async () => {
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  const { bot } = (await api("POST", "/api/bots", { name: "Restart fixture", modelSelection: { instanceId: "verification", model } })).body;
  const path = `/api/bots/${bot.id}/browser-extension`;
  expect((await api("POST", path, { action: "connect" })).status).toBe(200);
  const chrome = connectChrome();
  try {
    await expect.poll(async () => (await extension(bot.id)).profiles.map((profile: { profileId: string }) => profile.profileId)).toEqual([PROFILE]);
    const preview = (await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-extension&profile=${PROFILE}`)).body;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: {
      mode: "chrome-extension", profile: PROFILE,
      baseRevision: preview.baseRevision, disclosureKey: preview.disclosure.disclosureKey,
    } })).status).toBe(200);
  } finally { chrome.stop(); }

  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  expect((await liveBot(bot.id)).browserExtensionProfileId).toBe(PROFILE);
  const { bot: unpaired } = (await api("POST", "/api/bots", { name: "Unpaired fixture", modelSelection: { instanceId: "verification", model } })).body;
  expect((await extension(unpaired.id)).helper.running).toBe(false);
  expect((await extension(bot.id)).helper.running).toBe(true);
  const restartedChrome = connectChrome();
  try {
    await expect.poll(async () => (await extension(bot.id)).profiles.map((profile: { profileId: string }) => profile.profileId)).toEqual([PROFILE]);
    expect((await extension(bot.id)).bindings).not.toContainEqual(expect.objectContaining({ botId: bot.id }));
    expect(restartedChrome.received.filter((command) => !command.endsWith(" status"))).toEqual([]);
  } finally { restartedChrome.stop(); }
}, 120_000);
