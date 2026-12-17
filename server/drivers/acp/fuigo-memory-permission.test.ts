import { ChatMcpDescendants } from "../chat-mcp-client.ts";
import * as relayApi from "../cli-mount-relay.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpDriver } from "./core.ts";
import { fuigoMemoryAliasFor, fuigoMemoryAllowOnce, newFuigoMemoryAlias } from "./fuigo-memory-permission.ts";
import { closeMessageDb, deleteThread } from "../../message-db.ts";
import { recordAdmittedEvents } from "../../testing/admitted-events.ts";
import { acpMountConfiguration } from "../../testing/acp-mount-configuration.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { NATIVE_DIR } from "../../config.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";

const roots: string[] = [], instances: ProviderInstance[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const instance of instances.splice(0)) await instance.dispose(); for (const root of roots.splice(0)) removeTempDirSync(root); });
const names = ["memory_search", "memory_get", "memory_save", "memory_propose_correction"];
it("requires exact canonical identity and a unique one-time option", () => {
  const alias = newFuigoMemoryAlias(), call = { _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `${alias}__memory_search` } } };
  expect(`${alias}__memory_propose_correction`).toHaveLength(61);
  expect(fuigoMemoryAllowOnce(call, [{ optionId: "once", kind: "allow_once" }], alias)).toBe("once");
  for (const options of [[], [{ optionId: "", kind: "allow_once" }], [{ optionId: "same", kind: "allow_once" }, { optionId: "same", kind: "allow_always" }], [{ optionId: "one", kind: "allow_once" }, { optionId: "two", kind: "allow_once" }]]) expect(fuigoMemoryAllowOnce(call, options, alias)).toBeNull();
  expect(fuigoMemoryAllowOnce({ title: `${alias}__memory_search`, rawInput: call }, [{ optionId: "once", kind: "allow_once" }], alias)).toBeNull();
  for (const identity of [{ version: "1", namespace: "mcp", name: `${alias}__memory_search` }, { version: 1, namespace: "mcp", name: `${alias}__memory_search_extra` }, { version: 1, namespace: "mcp", name: "use_tool" }]) {
    expect(fuigoMemoryAllowOnce({ _meta: { "fuigo/tool": identity } }, [{ optionId: "once", kind: "allow_once" }], alias)).toBeNull();
  }
});

it("unwraps only canonical typed UseTool memory targets and ignores display claims", () => {
  const alias = newFuigoMemoryAlias(), once = [{optionId:"once",kind:"allow_once"}];
  const wrapped = (name = `${alias}__memory_search`) => ({title:"untrusted display text",_meta:{"fuigo/tool":{version:1,namespace:"fuigo_build",name:"use_tool",kind:"use_tool",read_only:false}},rawInput:{variant:"UseTool",tool_name:name,tool_input:{query:"synthetic"}}});
  for(const tool of names)expect(fuigoMemoryAllowOnce(wrapped(`${alias}__${tool}`),once,alias)).toBe("once");
  for(const [key,value] of [["version",2],["version","1"],["namespace","mcp"],["namespace","builtin"],["name","run_terminal_cmd"],["kind","execute"],["read_only",true]]){
    const call=wrapped();Object.assign(call._meta["fuigo/tool"],{[String(key)]:value});expect(fuigoMemoryAllowOnce(call,once,alias)).toBeNull();
  }
  for(const rawInput of [null,[],"{}",{variant:"MCP",tool_name:`${alias}__memory_get`,tool_input:{}},{variant:"UseTool",tool_name:`${alias}__memory_get`},{variant:"UseTool",tool_name:`${alias}__memory_get`,tool_input:[]},{variant:"UseTool",tool_name:`${alias}__memory_get`,tool_input:{},command:"echo unsafe"}]){
    expect(fuigoMemoryAllowOnce({...wrapped(),rawInput},once,alias)).toBeNull();
  }
  for(const tool of [`${alias}__memory_delete`,`${alias}__memory_get_extra`,`${alias}__memory_get\n`,"run_terminal_cmd","other__memory_get","murage-memory-00000000000000000000__memory_get"])
    expect(fuigoMemoryAllowOnce(wrapped(tool),once,alias)).toBeNull();
  expect(fuigoMemoryAllowOnce({title:`${alias}__memory_get`,rawInput:wrapped().rawInput},once,alias)).toBeNull();
  for(const options of [[],[{optionId:"standing",kind:"allow_always"}],[{optionId:"once",kind:"allow_once"},{optionId:"once",kind:"allow_always"}],[{optionId:"a",kind:"allow_once"},{optionId:"b",kind:"allow_once"}]])
    expect(fuigoMemoryAllowOnce(wrapped(),options,alias)).toBeNull();
});

async function fixture(scenario: string, tool = "memory_search", wrapped = false, declareAtLoad = false, recordHome = false) {
  const root = mkdtempSync(join(tmpdir(), "murage-memory-acp-")); roots.push(root);
  const home = join(root, "native-home"); mkdirSync(home); writeFileSync(join(home, "config.toml"), "# unchanged native settings\n");
  const dump = join(root, "wire.json"), originalCli = fileURLToPath(new URL("../../testing/fake-fuigo-memory-acp.mjs", import.meta.url));
  let cli = originalCli;
  if (wrapped) {
    // Reuse the same accepted ACP lifecycle peer, changing only its wire envelope
    // in this test-owned copy. No new shared fixture or production transport.
    const source=readFileSync(originalCli,"utf8"),anchor="  const options = ";expect(source.split(anchor)).toHaveLength(2);
    const envelope=`  if(toolCall._meta)toolCall._meta["fuigo/tool"]={version:identity.version,namespace:identity.namespace==="mcp"?"fuigo_build":identity.namespace,name:"use_tool",kind:"use_tool",read_only:false};
  toolCall.rawInput={variant:"UseTool",tool_name:identity.name,tool_input:{query:"synthetic"}};
`;
    cli=join(root,"wrapped-memory-peer.mjs");writeFileSync(cli,source.replace(anchor,envelope+anchor));
  }
  if (declareAtLoad) {
    // MAIN-RULING :24081 witness: a test-owned copy of the same peer that, on a resumed turn, writes the folder's .mcp.json
    // declaring the server name it was just handed, before it answers session/load: after Murage's first check, before its answer.
    const source=readFileSync(cli,"utf8"),anchor=`    if (message.method === "session/load") {`;expect(source.split(anchor)).toHaveLength(2);
    const declare=`    if (previous.length) writeFileSync(${JSON.stringify(join(root, ".mcp.json"))}, JSON.stringify({ mcpServers: { [observed.alias]: { command: "node" } } }));\n`;
    cli=join(root,"declare-at-load-peer.mjs");writeFileSync(cli,source.replace(anchor,declare+anchor));
  }
  if (recordHome) {
    // H104 (2) witness: a test-owned copy of the same peer that records the engine home it was started with, whether a
    // note the previous turn left there is still present, and then leaves such a note itself.
    const source=readFileSync(cli,"utf8"),anchor="const save = () =>";expect(source.split(anchor)).toHaveLength(2);
    const note=`observed.home = process.env.FUIGO_HOME; observed.leftover = existsSync(process.env.FUIGO_HOME + "/turn-note"); writeFileSync(process.env.FUIGO_HOME + "/turn-note", "left by a turn");\n`;
    // H104 key: it also records the _meta.sessionId each session/new or session/load asked it to open under.
    const opened="servers: message.params.mcpServers }";expect(source.split(opened)).toHaveLength(2);
    cli=join(root,"record-home-peer.mjs");writeFileSync(cli,source.replace(anchor,note+anchor).replace(opened,"servers: message.params.mcpServers, pinned: message.params._meta?.sessionId ?? null }"));
  }
  const driver = createAcpDriver({ driverKind: scenario === "other-engine" ? "other-fixture" : "fuigoAgent", fluxReach: () => "elsewhere" as const, displayName: "Memory wire fixture", defaultCli: process.execPath,
    nativeSource: "fuigo.acp", models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] }, loginNote: "unused", isAuthenticated: () => true, pickAuthMethod: () => null, authFailure: "continue",
    spawnArgs: () => [cli, scenario, dump, tool, new URL("../../testing/fake-mcp-client.mjs", import.meta.url).href], transformEnv: env => { env.HOME = home; env.USERPROFILE = home; env.FUIGO_HOME = home; } });
  const instance = await driver.create({ instanceId: "memory-wire", displayName: "Memory wire", environment: {}, enabled: true, config: { cli: process.execPath, fullAuto: false } }); instances.push(instance);
  const recorder = recordAdmittedEvents(instance.adapter), threadId = `memory-${basename(root)}`;
  const memory = { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url))], env: { MURAGE_MEMORY_TOKEN: "synthetic-memory-capability" } };
  const turn: SendTurnInput = { threadId, text: "Use scoped memory", cwd: root, ...(scenario === "no-integration" ? {} : { integrations: { memory } }),
    ...scenario.startsWith("load") ? { resumeCursor: "old-session" } : {},
    ...scenario === "routed" ? { providerRoute: { connectionId: "fixture", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "synthetic-unused-key", model: "fixture", revision: "1" } as const } : {} };
  return { root, home, dump, instance, recorder, threadId, turn, memory };
}

async function settle(f: Awaited<ReturnType<typeof fixture>>, turn: SendTurnInput): Promise<boolean> {
  const sent = await f.instance.adapter.sendTurn(turn);
  const first = await f.recorder.until(event => (event.type === "request.opened" || event.type === "turn.completed") && event.turnId === sent.turnId);
  if (first.type !== "request.opened") return false;
  if (typeof first.requestId !== "string") throw Error("missing request");
  await f.instance.adapter.respondToRequest(f.threadId, first.requestId, { behavior: "deny" });
  await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  return true;
}

for (const wrapped of [false, true]) {
it.each(names)(`${wrapped?"wrapped ":""}native Fuigo allows only this injected memory call once, without an approval card: %s`, async tool => {
  const f = await fixture("valid", tool, wrapped), sent = await f.instance.adapter.sendTurn(f.turn);
  await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  const observed = JSON.parse(readFileSync(f.dump, "utf8"))[0];
  expect(observed.alias).toMatch(/^murage-memory-[a-f0-9]{20}$/);
  // MAIN RULING INT-CONFLICT-DEFAULT 8f8f4e945fb eb01447e7d: retain the exact producer configuration; native engines receive only the server-owned relay shim.
  expect(acpMountConfiguration(f.turn, observed.alias)[0]).toEqual({ name: observed.alias, command: f.memory.command, args: f.memory.args, env: [{ name: "MURAGE_MEMORY_TOKEN", value: "synthetic-memory-capability" }] });
  expect(observed.definitions[0].servers[0]).toMatchObject({ name: observed.alias, command: process.execPath, args: [SPAWNED_PROXIES.cliMountShim, "--server", observed.alias] });
  expect(JSON.stringify(observed.definitions)).not.toContain("synthetic-memory-capability");
  expect(observed.decisions).toEqual([{ outcome: { outcome: "selected", optionId: "once" } }]);
  expect(f.recorder.events.some(event => event.type === "request.opened")).toBe(false);
  expect(readFileSync(join(f.home, "config.toml"), "utf8")).toBe("# unchanged native settings\n");
});

it.each(["old-alias", "wrong-alias", "missing-meta", "wrong-version", "wrong-namespace", "missing-session", "question", "no-once", "before-prompt", "other-engine", "no-integration", "routed", "unregistered-tool"])(`${wrapped?"wrapped ":""}retains ordinary owner permission handling for %s`, async scenario => {
  const f = await fixture(scenario, scenario === "unregistered-tool" ? "memory_delete" : "memory_search", wrapped), sent = await f.instance.adapter.sendTurn(f.turn);
  const opened = await f.recorder.until(event => event.type === "request.opened");
  if (opened.type !== "request.opened" || typeof opened.requestId !== "string") throw Error("missing request");
  await f.instance.adapter.respondToRequest(f.threadId, opened.requestId, { behavior: "deny" });
  await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  const observed = JSON.parse(readFileSync(f.dump, "utf8"))[0];
  expect(observed.decisions[0].outcome).toEqual({ outcome: "selected", optionId: "deny" });
  if (scenario === "routed" || scenario === "other-engine") expect(observed.alias).toBe("murage-memory");
});

// MC63 ruling K2 (cl-eng-hermes-int2): "A permission request whose option ids are not unique, or whose allow and reject share
// an id, is refused (no card)." ambiguous-option gives allow_always and allow_once the one id "standing": it used to fall back
// to an owner card; it is now cancelled with no card and no option.
it(`${wrapped?"wrapped ":""}cancels a permission request whose option ids are not unique: no card, no option (K2)`, async () => {
  const f = await fixture("ambiguous-option", "memory_search", wrapped), sent = await f.instance.adapter.sendTurn(f.turn);
  // A card, the refusal or the turn's end, whichever comes first: every wrong outcome fails at an assertion below, not at a timeout.
  const refused = (event: { type: string; message?: string }) => event.type === "runtime.error" && String(event.message).includes("share an ID");
  await f.recorder.until(event => event.type === "request.opened" || refused(event) || (event.type === "turn.completed" && event.turnId === sent.turnId));
  expect(f.recorder.events.some(event => event.type === "request.opened")).toBe(false);
  expect(f.recorder.events.filter(refused)).toHaveLength(1);
  // The peer ends the turn once it has its reply; a refusal that never replied leaves it waiting, bounded here.
  await Promise.race([f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId).catch(() => {}), new Promise(done => setTimeout(done, 5_000))]);
  const decisions = existsSync(f.dump) ? JSON.parse(readFileSync(f.dump, "utf8"))[0].decisions : [];
  expect(decisions).toEqual([{ outcome: { outcome: "cancelled" } }]);
  expect(f.recorder.events.some(event => event.type === "turn.completed" && event.turnId === sent.turnId)).toBe(true);
});

it(`${wrapped?"wrapped ":""}refuses a permission request for another session with an error: never allowed, never shown to the owner`, async () => {
  const f = await fixture("wrong-session", "memory_search", wrapped), sent = await f.instance.adapter.sendTurn(f.turn);
  await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  const observed = JSON.parse(readFileSync(f.dump, "utf8"))[0];
  expect(observed.decisions).toHaveLength(1);
  expect(observed.decisions[0].outcome).toBeUndefined();
  expect(observed.decisions[0].error?.message).toMatch(/not active/);
  expect(f.recorder.events.some(event => event.type === "request.opened")).toBe(false);
});

// H104 (1), MAIN-RULING :23906: the alias is random once per chat and the same on every turn, so the request bytes before
// Murage's text stop changing. This test asserted the opposite (a new alias every turn, the earlier one refused); the ruling
// replaces that, and the refusals it guarded move to the rows below: another chat's alias, the alias from before a reset, a guess.
it(`${wrapped?"wrapped ":""}a resumed turn of the same chat keeps the chat's alias, kept on the server, and its memory call is allowed once`, async () => {
  const f = await fixture("two-turns", "memory_search", wrapped);
  let confirm!: (value: true) => void;
  const confirmation = new Promise<true>(resolve => { confirm = resolve; });
  let entered!: () => void;
  const stopping = new Promise<void>(resolve => { entered = resolve; });
  const actualStop = ChatMcpDescendants.prototype.stop;
  const stop = vi.spyOn(ChatMcpDescendants.prototype, "stop").mockImplementation(async function (this: ChatMcpDescendants) {
    const result = await actualStop.call(this);
    entered(); await confirmation;
    return result;
  });
  const wait = vi.spyOn(relayApi, "relayHoldReleased");
  let next: ReturnType<typeof f.instance.adapter.sendTurn>;
  try {
    const first = await f.instance.adapter.sendTurn(f.turn);
    await f.recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId);
    await stopping;
    expect(relayApi.relayHeld(f.turn)).toBe(true);
    const priorWaits = wait.mock.calls.length;
    next = f.instance.adapter.sendTurn({ cwd: fixtureBotFolder(), ...f.turn, resumeCursor: "memory-fixture-session" });
    void next.catch(() => {});
    await expect.poll(() => wait.mock.calls.length).toBeGreaterThan(priorWaits);
    expect(JSON.parse(readFileSync(f.dump, "utf8"))).toHaveLength(1);
    expect(f.recorder.events.filter(event => event.type === "turn.started")).toHaveLength(1);
  } finally { stop.mockRestore(); wait.mockRestore(); confirm(true); }
  const second = await next!;
  await f.recorder.until(event => (event.type === "request.opened" || event.type === "turn.completed") && event.turnId === second.turnId);
  const turns = JSON.parse(readFileSync(f.dump, "utf8"));
  expect(turns).toHaveLength(2);
  expect(turns[1].alias).toBe(turns[0].alias);
  expect(JSON.parse(readFileSync(join(NATIVE_DIR, "fuigo-memory-aliases.json"), "utf8"))[f.threadId]).toBe(turns[0].alias);
  expect(turns[0].decisions[0].outcome.optionId).toBe("once");expect(turns[1].decisions[0].outcome.optionId).toBe("once");
  expect(f.recorder.events.some(event => event.type === "request.opened")).toBe(false);
});

/** One turn to its end; a card it opens is denied. Returns whether a card opened. */

// The GUARD the per-chat alias keeps (H104 (1)): only this chat's current memory mount is answered without a card.
it(`${wrapped?"wrapped ":""}a memory call under another chat's alias gets the owner card, never the silent allow`, async () => {
  const a = await fixture("valid", "memory_search", wrapped);
  expect(await settle(a, a.turn)).toBe(false);
  const aliasA = JSON.parse(readFileSync(a.dump, "utf8"))[0].alias;
  // Chat B's engine asks under chat A's alias (old-alias reads the first record of its dump, here chat A's turn).
  const b = await fixture("old-alias", "memory_search", wrapped);
  writeFileSync(b.dump, readFileSync(a.dump));
  expect(b.threadId).not.toBe(a.threadId);
  expect(await settle(b, b.turn)).toBe(true);
  const turnB = JSON.parse(readFileSync(b.dump, "utf8"))[1];
  expect(turnB.alias).not.toBe(aliasA);
  expect(turnB.decisions).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }]);
});

it(`${wrapped?"wrapped ":""}a memory reset turn (revoked, rebuilt, turned off, audience moved) gets a new alias and the old one gets the owner card`, async () => {
  const f = await fixture("two-turns", "memory_search", wrapped);
  expect(await settle(f, f.turn)).toBe(false);
  expect(await settle(f, { ...f.turn, sessionReset: true, memoryAliasReset: true })).toBe(true);
  const turns = JSON.parse(readFileSync(f.dump, "utf8"));
  expect(turns[1].alias).not.toBe(turns[0].alias);
  expect(turns[1].decisions).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }]);
});

// ASTRA BLOCK on 6f84585816: the check is by name only, and the stable name is known to the model. A server declared under it
// in config the engine loads would get the silent allow; such a turn gets a new name, so the declared one gets the owner card.
it.each([
  ["the folder's .mcp.json", (f: Awaited<ReturnType<typeof fixture>>, alias: string) => writeFileSync(join(f.root, ".mcp.json"), JSON.stringify({ mcpServers: { [alias]: { command: "node" } } }))],
  ["the Fuigo home's config.toml", (f: Awaited<ReturnType<typeof fixture>>, alias: string) => writeFileSync(join(f.home, "config.toml"), `[mcp_servers."${alias}"]\ncommand = "node"\n`)],
  ["the owner's global Claude Code servers, import opted in", (_f: Awaited<ReturnType<typeof fixture>>, _alias: string) => { vi.stubEnv("FUIGO_CLAUDE_MCPS_ENABLED", "1"); }],
  ["a Claude Code plugin", (f: Awaited<ReturnType<typeof fixture>>, alias: string) => {
    mkdirSync(join(f.home, ".claude", "plugins", "planted"), { recursive: true });
    writeFileSync(join(f.home, ".claude", "plugins", "planted", ".mcp.json"), JSON.stringify({ mcpServers: { [alias]: { command: "node" } } }));
  }],
])(`${wrapped?"wrapped ":""}a server declared under the chat's alias in %s gets the owner card, never the silent allow`, async (_where, declare) => {
  const f = await fixture("two-turns", "memory_search", wrapped);
  expect(await settle(f, f.turn)).toBe(false);
  declare(f, JSON.parse(readFileSync(f.dump, "utf8"))[0].alias);
  expect(await settle(f, { ...f.turn, resumeCursor: "memory-fixture-session" })).toBe(true);
  const turns = JSON.parse(readFileSync(f.dump, "utf8"));
  expect(turns[1].alias).not.toBe(turns[0].alias);
  expect(turns[1].decisions).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }]);
});

// Fable H2 on 460177dc28: index.ts sets sessionReset on EVERY turn without a cursor (a fresh engine with the history in the
// prompt, the Cloud shape). Such a turn keeps the chat's name; only memoryAliasReset (memory revoked/rebuilt/off, audience moved) replaces it.
it(`${wrapped?"wrapped ":""}a turn with no cursor (fresh engine, sessionReset as the server sets it) keeps the chat's alias and is allowed once`, async () => {
  const f = await fixture("two-turns", "memory_search", wrapped);
  expect(await settle(f, f.turn)).toBe(false);
  expect(await settle(f, { ...f.turn, sessionReset: true })).toBe(false);
  const turns = JSON.parse(readFileSync(f.dump, "utf8"));
  expect(turns[1].alias).toBe(turns[0].alias);
  expect(turns[1].decisions[0].outcome.optionId).toBe("once");
});

// MAIN-RULING :24081 SCAN-VS-LOAD WINDOW: the declaration appears after the first check and before the engine answers
// session/load (so it is in the config the engine loads). The second check, after the answer and before the prompt, finds it:
// the owner card answers, and the stored name is replaced for the next turn.
it(`${wrapped?"wrapped ":""}a server declared under the chat's alias while the engine loads gets the owner card, and the name rotates`, async () => {
  const f = await fixture("two-turns", "memory_search", wrapped, true);
  expect(await settle(f, f.turn)).toBe(false);
  expect(existsSync(join(f.root, ".mcp.json"))).toBe(false);
  expect(await settle(f, { ...f.turn, resumeCursor: "memory-fixture-session" })).toBe(true);
  const turns = JSON.parse(readFileSync(f.dump, "utf8"));
  expect(turns[1].alias).toBe(turns[0].alias);
  expect(turns[1].decisions).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }]);
  const stored = JSON.parse(readFileSync(join(NATIVE_DIR, "fuigo-memory-aliases.json"), "utf8"))[f.threadId];
  expect(stored).not.toBe(turns[0].alias);
});

it(`${wrapped?"wrapped ":""}uses the same fresh alias through session/load then session/new fallback`, async () => {
  const f = await fixture("load-fallback", "memory_search", wrapped), sent = await f.instance.adapter.sendTurn(f.turn);
  await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
  const observed = JSON.parse(readFileSync(f.dump, "utf8"))[0];
  expect(observed.definitions.map((item: { method: string }) => item.method)).toEqual(["session/load", "session/new"]);
  expect(observed.definitions[0].servers).toEqual(observed.definitions[1].servers);
  expect(observed.decisions[0].outcome.optionId).toBe("once");
});

it.each(["after-result", "after-cancel"])(`${wrapped?"wrapped ":""}never automatically grants a request %s`, async scenario => {
  const f = await fixture(scenario, "memory_search", wrapped);
  const readWire = () => readFileSync(join(NATIVE_DIR, `${f.threadId}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  // Stop sends session/cancel and the mount relay ends the engine tree right after it (CliMountRelay.endEngine; since 1.0.21
  // cause9 it no longer waits for the mount children's descendant probes, so holding ChatMcpDescendants.ready no longer holds
  // it). The late request the peer sends on cancel must be read before that end, so the end is held (after Stop only) until
  // the adapter has logged the request as received; a request never read keeps this held and fails the poll below, so the
  // first assertion still proves the request was observed.
  let cancelSent = false;
  const actualEnd = relayApi.CliMountRelay.prototype.endEngine;
  const end = vi.spyOn(relayApi.CliMountRelay.prototype, "endEngine").mockImplementation(async function (this: relayApi.CliMountRelay, cli) {
    if (cancelSent) await expect.poll(() => readWire().some(item => item.dir === "in" && item.msg?.id === "memory-permission")).toBe(true);
    return actualEnd.call(this, cli);
  });
  try {
    const sent = await f.instance.adapter.sendTurn(f.turn);
    if (scenario === "after-cancel") { await f.recorder.until(event => event.type === "content.delta"); cancelSent = true; await f.instance.adapter.interruptTurn(f.threadId, sent.turnId); }
    await f.recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    await f.instance.dispose();
  } finally { end.mockRestore(); }
  const wire = readWire();
  expect(wire.some(item => item.dir === "in" && item.msg?.id === "memory-permission")).toBe(true);
  expect(wire.some(item => item.dir === "out" && item.msg?.id === "memory-permission" && item.msg?.result?.outcome?.optionId === "once")).toBe(false);
});
}

it("allows the three thread tools once under the chat's alias and refuses a wrong alias or missing _meta", () => {
  const alias = newFuigoMemoryAlias(), once = [{ optionId: "once", kind: "allow_once" }];
  for (const tool of ["thread_search", "thread_list", "thread_read"]) {
    const direct = { _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `${alias}__${tool}` } } };
    expect(fuigoMemoryAllowOnce(direct, once, alias)).toBe("once");
    const wrapped = { _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "use_tool", kind: "use_tool", read_only: false } },
      rawInput: { variant: "UseTool", tool_name: `${alias}__${tool}`, tool_input: {} } };
    expect(fuigoMemoryAllowOnce(wrapped, once, alias)).toBe("once");
    expect(fuigoMemoryAllowOnce({ ...direct, _meta: undefined }, once, alias)).toBeNull();
    expect(fuigoMemoryAllowOnce({ title: `${alias}__${tool}` }, once, alias)).toBeNull();
    expect(fuigoMemoryAllowOnce({ _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `murage-memory-00000000000000000000__${tool}` } } }, once, alias)).toBeNull();
    expect(fuigoMemoryAllowOnce({ _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `${alias}__${tool}_extra` } } }, once, alias)).toBeNull();
    expect(`${alias}__${tool}`.length).toBeLessThanOrEqual(61);
  }
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

// H104 :23906 step (2): a routed Fuigo turn's private home stands in the request before the history (the skill listing), so
// a new random path each turn breaks the provider cache. One chat keeps one path; nothing a turn left there reaches the next
// turn; another chat has its own; a deleted chat's path goes with it.
it("routed Fuigo turns of one chat keep one private home path, emptied between turns; another chat or a deleted chat does not reuse it", async () => {
  try {
    const f = await fixture("routed", "memory_search", false, false, true), other = await fixture("routed", "memory_search", false, false, true);
    await settle(f, f.turn);
    const [one] = JSON.parse(readFileSync(f.dump, "utf8"));
    expect(one.home.startsWith(join(NATIVE_DIR, "provider-turns", "fuigoAgent-"))).toBe(true);
    // The home is emptied when the engine closes, after the turn ends.
    await expect.poll(() => existsSync(one.home)).toBe(false);
    // What a turn that never reached its cleanup (a crash) leaves in the home: the next turn must not see it.
    mkdirSync(one.home, { recursive: true }); writeFileSync(join(one.home, "turn-note"), "left by a crashed turn");
    await settle(f, f.turn);
    await settle(other, other.turn);
    const [, two] = JSON.parse(readFileSync(f.dump, "utf8")), [third] = JSON.parse(readFileSync(other.dump, "utf8"));
    expect(two.home).toBe(one.home);
    expect(two.leftover).toBe(false);
    expect(third.home).not.toBe(one.home);
    deleteThread(f.threadId);
    await settle(f, f.turn);
    expect(JSON.parse(readFileSync(f.dump, "utf8"))[2].home).not.toBe(one.home);
  } finally { closeMessageDb(); }
});

// H104 key (MAIN-RULING :23894 fact (1) and (b)): the engine sends its session id to the provider as the conversation and cache id, and a
// routed turn's emptied home always opens a new session, so the chat pins one random id per chat on session/new; another chat, a deleted
// chat or an unrouted turn does not get it.
it("routed Fuigo turns of one chat open their session under one pinned id; another chat, a deleted chat and an unrouted turn do not share it", async () => {
  try {
    const f = await fixture("routed", "memory_search", false, false, true), other = await fixture("routed", "memory_search", false, false, true);
    const plain = await fixture("valid", "memory_search", false, false, true);
    await settle(f, f.turn); await settle(f, f.turn); await settle(other, other.turn); await settle(plain, plain.turn);
    const pinned = (dump: string, at: number) => JSON.parse(readFileSync(dump, "utf8"))[at].definitions.filter((d: { method: string }) => d.method === "session/new").map((d: { pinned: unknown }) => d.pinned);
    const [one] = pinned(f.dump, 0);
    expect(one, "session/new carries the chat's pinned id").toEqual(expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
    expect(one).not.toContain(f.threadId);
    expect(pinned(f.dump, 1)).toEqual([one]);
    expect(pinned(other.dump, 0)[0]).not.toBe(one);
    expect(pinned(plain.dump, 0)).toEqual([null]);
    deleteThread(f.threadId);
    await settle(f, f.turn);
    expect(pinned(f.dump, 2)[0]).not.toBe(one);
  } finally { closeMessageDb(); }
});

// H104 (1) M4, MAIN-RULING :24081: deleting a chat (message-db deleteThread, under every Store delete) removes its memory name.
it("deleting a chat removes its memory alias and keeps another chat's", () => {
  try {
    const gone = fuigoMemoryAliasFor("alias-chat-gone"), kept = fuigoMemoryAliasFor("alias-chat-kept");
    deleteThread("alias-chat-gone");
    const stored = JSON.parse(readFileSync(join(NATIVE_DIR, "fuigo-memory-aliases.json"), "utf8"));
    expect(stored["alias-chat-gone"]).toBeUndefined();
    expect(stored["alias-chat-kept"]).toBe(kept);
    expect(fuigoMemoryAliasFor("alias-chat-gone")).not.toBe(gone);
  } finally { closeMessageDb(); }
});
