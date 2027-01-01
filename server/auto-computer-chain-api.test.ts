// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-CHAIN (FABLE n4:15765 H1; ARBITER arb-rung3a :15798 A1/A2): a request a non-owner started (a room whose person is not the owner),
// asked or delegated by that room's bot into another bot, runs in that person's own task of the target bot ("Channel conversation",
// execution-audience.ts humanTask), not in an owner thread: humanIsOwner is false, so directOwnerAudience is false and fullAccessOrigin
// reads "other". It is kept off the screen by the non-owner computer clamp, two layers read by `wants`: store.ts projectBotForTask
// (`computer:"off"`) and index.ts `bot.computer="off"` under `!humanIsOwner`. W-CHAIN-LOCAL (This computer; no autoHostOwnerTurn term)
// is RED only with both dropped (CLAMP-PA); W-CHAIN (Auto) only with both dropped AND autoHostOwnerTurn forced true (CLAMP-PA+B-NOOP), its
// defence in depth (q1025-rung3-r5 receipts). Either way: no computer mounted, the engine's click reaches no driver.
//
// Drives the real server over HTTP: room post (POST /api/groups/:id/messages), the room bot's own agents token on the real ask and
// delegate routes, the fake Claude CLI's permission prompt dispatching one click on whatever computer it was handed, and a fake host
// driver whose log is the ground truth. Seed only, by a load hook: the room's thread is bound to a person (as a Telegram room is) and that person's message starts the room
// bot's turn, as the channel's inbound delivery does (no channel can run in a --network none container); the owner cannot post there.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { autoHostFacts, autoHostFactsHookSource } from "./testing/auto-host-facts.ts";

/** Spelled out, never read from server/local-routing.ts (same rule as auto-computer-consent-api.test.ts). */
const AUTO_REACHES_HOST = ["darwin", "linux", "win32"].includes(process.platform);

const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'chain-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'click', description: 'Click the fixture window', inputSchema: { type: 'object', properties: { window_id: { type: 'integer' } }, required: ['window_id'] } }] };
  else if (rpc.method === 'tools/call') {
    appendFileSync(log, rpc.params.name + String.fromCharCode(10));
    result = rpc.params.name === 'list_windows'
      ? { structuredContent: { windows: [{ pid: 7, window_id: 1, app_name: 'Fixture editor' }] } }
      : { content: [{ type: 'text', text: 'chain-pong' }] };
  }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_LOG: "path.join(dataDir, 'host-calls.log')", CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
const look = { tool: "mcp__computer__get_window_state", input: { pid: 7, window_id: 1 }, ask: true };
const click = { tool: "mcp__computer__click", input: { window_id: 1, screen_view: "$last_screen_view" }, ask: true };
process.env.FAKE_CLAUDE_PERM_STEPS_FILE = path.join(dataDir, "screen-steps.json");
fs.writeFileSync(process.env.FAKE_CLAUDE_PERM_STEPS_FILE, JSON.stringify({ mount: "computer", messages: [[
  { tool: "mcp__computer__bring_to_front", input: { window_id: 1 }, ask: true },
  look,
  click, // stale in the same reply as the look, so the host refreshes the view
], [look], [click]] }));
process.env.FAKE_CLAUDE_PERM_ANY_LINE = '1';
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 let source=fs.readFileSync(new URL(url),'utf8');
 source="import {bindHumanThread as fixtureBind,observeVerifiedHuman as fixtureObserve,linkHumanBinding as fixtureLink,resolveHumanBinding as fixtureResolve} from './human-principals.ts';import {ownerMemoryTicket as fixtureTicket} from './memory/authority.ts';\\n"+source;
 const anchor='let group = store.createGroup(name, memberIds.filter(id => !stagedMembers.includes(id)), false, section, setup);';
 if(!source.includes(anchor))throw Error('person room seed anchor missing');
 source=source.replace(anchor,anchor+\`
 if(name.startsWith('Chain person room')){const id=fixtureObserve({platform:'telegram',authorityId:'chain-fixture',userId:group.id,connectionId:'chain-fixture'});fixtureLink(fixtureTicket(),{bindingId:id,expectedRevision:1,as:'person'});fixtureBind(group.threadId,fixtureResolve(id));store.appendMessage(group.threadId,{role:'user',kind:'text',text:'__fixture_hold_authority__ wchain-room-'+group.id});setTimeout(()=>void runGroupMemberTurn(group.id,group.threadId,memberIds[0],0),0);}
 \`);
 ${autoHostFactsHookSource}
 return {format:'module-typescript',shortCircuit:true,source};
}});
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> = headers) => {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(40_000), headers: { ...extra, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const hostCalls = () => {
  const file = `${fixture.info.dataDir}/host-calls.log`;
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const findDump = (marker: string): any => {
  try {
    const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").findLast((entry) => entry.includes(marker));
    return line ? withTurnSecrets(JSON.parse(line)) : undefined;
  } catch { return undefined; }
};
const dumpOf = async (marker: string) => {
  await expect.poll(() => Boolean(findDump(marker)), { timeout: 25_000, message: `setup: a turn carrying ${marker} started` }).toBe(true);
  return findDump(marker);
};
const turnText = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []).map((message: any) => String(message.text ?? "")).join("\n");
const makeBot = async (name: string, patch: Record<string, unknown>) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false, composio: false, sharedWith: { mode: "none", teams: [] }, ...patch })).status).toBe(200);
  return bot;
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, dumpLog: true, portRange: { from: 18_799, span: 200 } });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const CHAIN_ROWS = [
  { name: "W-CHAIN", route: "ask-bot", computer: null },
  { name: "W-CHAIN", route: "delegate-bot", computer: null },
  { name: "W-CHAIN-LOCAL", route: "ask-bot", computer: "local" },
  { name: "W-CHAIN-LOCAL", route: "delegate-bot", computer: "local" },
] as const;

it.runIf(AUTO_REACHES_HOST).each(CHAIN_ROWS)("$name a $route from a person's room into an allowed No limits bot (computer $computer): no screen mounted, the engine's click reaches no driver", async ({ name, route, computer }) => {
  const tag = `${route === "ask-bot" ? "ask" : "delegate"}-${computer ?? "auto"}`;
  const source = await makeBot(`Chain room bot ${tag}`, { computer: "off" });
  // the target: Auto (or This computer), its one-time answer Allow stored, No limits (the widest level any chain could borrow)
  const target = await makeBot(`Chain target ${tag}`, { computer, hostComputerConsent: "allowed" });
  expect((await raiseLevel(api, target.id, { noLimits: true, acknowledgeNoLimits: true, hostComputerConsent: "allowed" })).status).toBe(200);
  const room = await api("POST", "/api/groups", { name: `Chain person room ${tag}`, memberIds: [source.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: source.id } } });
  expect(room.status, JSON.stringify(room.body)).toBe(201);
  const roomMarker = `wchain-room-${room.body.group.id}`;
  const roomTurn = await dumpOf(roomMarker);
  const env = roomTurn.mcpConfig.mcpServers.agents.env;
  expect(env.MURAGE_THREAD_ID, "setup: the room bot's turn runs in the person's room").toBe(room.body.group.threadId);
  const before = hostCalls().length;
  const marker = `wchain-${tag}`;
  const sent = fetch(fixture.info.url + `/api/internal/${route}`, { method: "POST", signal: AbortSignal.timeout(40_000),
    headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: room.body.group.threadId, toBotId: target.id, message: `__fixture_permission_tool__ ${marker}` }) })
    .then(async (response) => ({ status: response.status, body: await response.text() })).catch((error) => ({ status: 0, body: String(error) }));
  try {
    // setup: the route admitted the chain (a refusal answers at once; an admitted ask holds until the chained turn ends)
    const early = await Promise.race([sent, new Promise((resolve) => setTimeout(() => resolve("held"), 3_000))]);
    // a delegation waits for the room bot's turn to end: let it end
    if (route === "delegate-bot") writeFileSync(join(fixture.fixtureFinishGateDir, String(roomTurn.pid)), "finish");
    await expect.poll(() => Boolean(findDump(marker)), { timeout: 25_000, message: `setup: the chained turn started (route answered ${JSON.stringify(early)})` }).toBe(true);
    const chained = findDump(marker);
    // setup: the deciding facts at the mount decision (index.ts autoHostOwnerTurn) of the target's only turn: a non-owner turn
    // (humanIsOwner false: turnAudienceIsOwner of a thread bound to the person) outside the target's owner thread
    const facts = autoHostFacts(fixture.info.dataDir, target.id);
    const threadId = facts?.threadId ?? "";
    expect({ owner: threadId === target.threadId, humanIsOwner: facts?.humanIsOwner, directOwnerAudience: facts?.directOwnerAudience, fullAccessOrigin: facts?.fullAccessOrigin },
      "setup: the chained turn reached the mount decision as a non-owner turn in the person's thread").toEqual({ owner: false, humanIsOwner: false, directOwnerAudience: false, fullAccessOrigin: "other" });
    // the row: nothing mounted (asserted before the click wait, so a mounting mutant fails here, not at a card wait)
    expect(chained.mcpConfig?.mcpServers?.computer !== undefined, `${name} a non-owner chain mounted a computer (facts ${JSON.stringify(facts)})`).toBe(false);
    // setup: the engine really tried the click (its permission prompt was answered, or is held at an open card, as W-OUT4 reads it)
    await expect.poll(async () => (await turnText(threadId)).includes("permission: ") || ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []).some((message: any) => message.card && (message.card.requestId || message.card.requestHandle) && message.card.answered === undefined), { timeout: 20_000, message: `setup: ${JSON.stringify(await Promise.race([sent, Promise.resolve("pending")]))}` }).toBe(true);
    expect(hostCalls().slice(before), `${name} a non-owner chain reached the driver`).toEqual([]);
    expect({ computer: facts?.computer, wants: facts?.wants }, `${name} FENCE-PIN (ARBITER2, last): the chained turn was not clamped to computer/wants "off"`).toEqual({ computer: "off", wants: "off" });
  } finally {
    for (const task of (await api("GET", `/api/bots/${target.id}`)).body?.bot?.tasks ?? []) await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: task.threadId }).catch(() => undefined);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(roomTurn.pid)), "finish");
  }
}, 90_000);

// Control: the same targets (Auto, This computer), the owner's own typed words in the bot's own thread, the same engine click: the screen
// is mounted and the click reaches the driver once (Q2 ruled A). Without these rows W-CHAIN could pass on a harness that never mounts.
it.runIf(AUTO_REACHES_HOST).each([null, "local"] as const)("W-CHAIN control (computer %s): the owner's own message to the same allowed No limits bot mounts this computer and the click reaches the driver", async (computer) => {
  const target = await makeBot(`Chain control ${computer ?? "auto"}`, { computer, hostComputerConsent: "allowed" });
  expect((await raiseLevel(api, target.id, { noLimits: true, acknowledgeNoLimits: true, hostComputerConsent: "allowed" })).status).toBe(200);
  const before = hostCalls().length;
  const marker = `wchain-control-${computer ?? "auto"}`;
  expect((await api("POST", `/api/bots/${target.id}/messages`, { threadId: target.threadId, text: `__fixture_permission_tool__ ${marker}` })).status).toBe(202);
  try {
    const turn = await dumpOf(marker);
    await expect.poll(async () => (await turnText(target.threadId)).includes("permission: "), { timeout: 20_000, message: "setup: the engine tried the click" }).toBe(true);
    expect({ mounted: turn.mcpConfig?.mcpServers?.computer !== undefined, calls: hostCalls().slice(before) }, "W-CHAIN control: the owner's own turn").toEqual({ mounted: true, calls: ["list_windows", "bring_to_front", "list_windows", "get_window_state", "list_windows", "get_window_state", "list_windows", "get_window_state", "list_windows", "click"] });
  } finally { await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId }).catch(() => undefined); }
}, 60_000);
