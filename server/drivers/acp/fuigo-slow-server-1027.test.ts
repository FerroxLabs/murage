// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.27, public issues #54 #31 #25: a bot on Fuigo answered without its question card, bot messaging and memory ("Tool not found:
// agents__ask_user"), or a delegation did not start. Fuigo registers the tools of a session's servers together, once the slowest one
// has answered or failed: one server that connects and never lists its tools leaves all of them "initializing". When the wait ran out
// the gate (core.ts) let go of Murage's own servers, which had answered at once, or refused the delegated turn.
// Real Fuigo driver, real mount relay and server processes; the engine is the fake one with FAKE_ACP_MCP_BATCH=1, which lists servers
// as the real 1.0.53 was measured to. The same rows on the real binary: fuigo-slow-server-real-1027.test.ts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance } from "../../contracts.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { resetAcpMcpReadinessForTests, type AcpConfig } from "./core.ts";
import { FuigoAgentDriver } from "./fuigo.ts";
import { GrokAgentDriver } from "./grok.ts";

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
/** A stdio server that answers initialize ("mute" never does) and calls at once, and tools/list only when its argument says so
 *  ("switch": while the file "hang" is not there; "once" the same, and with it only the first initialize; "errors": with an error). */
const SERVER = `
const kind = process.argv[2], hang = require("node:fs").existsSync(require("node:path").join(__dirname, "hang")), lists = kind === "lists" || (kind === "switch" || kind === "once") && !hang;
let started = 0;
const say = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") kind === "mute" || kind === "once" && hang && started++ || say({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
  else if (m.method === "tools/list") { if (kind === "errors") say({ id: m.id, error: { code: -32601, message: "Method not found" } }); if (lists) say({ id: m.id, result: { tools: [{ name: "proof_echo", inputSchema: { type: "object", properties: {} } }] } }); }
  else if (m.method === "tools/call") say({ id: m.id, result: { content: [{ type: "text", text: "ECHO" }] } });
});`;
let home: string, instance: ProviderInstance | undefined, recorder: EventRecorder | undefined;
beforeEach(() => {
  resetAcpMcpReadinessForTests(); ensureDirs();
  home = mkdtempSync(join(tmpdir(), "fuigo-slow-"));
  writeFileSync(join(home, "server.cjs"), SERVER);
  // The product's wait is 45 s; the rows need its end, not its length.
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "3000");
});
afterEach(async () => {
  recorder?.stop(); recorder = undefined;
  await instance?.dispose().catch(() => {}); instance = undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs(); setWarmAcpReuseSource(() => undefined); setWarmS2rSource(() => undefined); removeTempDirSync(home);
});

const LISTS = "lists", HANGS = "hangs", SWITCH = "switch", MUTE = "mute", ONCE = "once", ERRORS = "errors";
type Row = { agents: string; memory?: string; browser?: string; custom?: Record<string, string>; delegated?: boolean; keptFirst?: boolean; hungFirst?: boolean; grok?: boolean };
async function firstTurn(row: Row, engine: Record<string, string> = { FAKE_ACP_MCP_BATCH: "1" }) {
  const rpc = join(home, "rpc.jsonl"), tools = join(home, "tools.jsonl"), spawns = join(home, "spawns.log");
  writeFileSync(rpc, ""); writeFileSync(tools, ""); writeFileSync(spawns, "");
  const driver = (row.grok ? GrokAgentDriver : FuigoAgentDriver) as unknown as ProviderDriver<AcpConfig>;
  instance = await driver.create({ instanceId: "fuigo-slow", displayName: "Fuigo", enabled: true, config: driver.decodeConfig({ cli, fullAuto: false }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only", XAI_API_KEY: "fixture-only", FAKE_ACP_RPC_FULL_LOG: rpc,
      FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1",
      FAKE_ACP_PROMPT_SCOPE: "1", FAKE_ACP_PSCOPE_MCP_CALL: "agents:proof_echo", FAKE_ACP_TOOL_LOG: tools, FAKE_ACP_SPAWN_LOG: spawns, ...engine } });
  bindFixtureAdapter(instance.adapter);
  recorder = recordEvents(instance.adapter);
  const server = (kind: string) => ({ command: process.execPath, args: [join(home, "server.cjs"), kind], env: {} });
  const audience = row.delegated ? { audience: "non-owner", decidedOwner: false } : { audience: "owner", decidedOwner: true };
  const send = (more: object = {}) => instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "fuigo-slow", text: "go", hostPowerOwnerTurn: !row.delegated,
    warmIdentity: { botId: "fuigo-slow-bot", ...audience }, ...(row.delegated ? { requiresAgentsMount: true } : {}),
    integrations: { agents: server(row.agents), ...(row.memory ? { memory: server(row.memory) } : {}), ...(row.browser ? { browser: server(row.browser) } : {}),
      ...(row.custom ? { custom: Object.fromEntries(Object.entries(row.custom).map(([name, kind]) => [name, server(kind)])) } : {}) }, ...more } as never);
  let resume = {};
  if (row.keptFirst || row.hungFirst) {
    // A message with every server up leaves its engine to the next one; then the "switch" servers stop answering (hungFirst: the reverse).
    if (row.hungFirst) writeFileSync(join(home, "hang"), "");
    const first = await send();
    await recorder.until(e => e.type === "turn.completed" && e.turnId === first.turnId, 40_000);
    await instance.adapter.awaitTurnTeardown?.("fuigo-slow", first.turnId);
    resume = { resumeCursor: (recorder.events as unknown as Array<Record<string, any>>).findLast(e => e.type === "session.started")?.sessionId };
    if (row.hungFirst) rmSync(join(home, "hang")); else writeFileSync(join(home, "hang"), "");
    writeFileSync(tools, "");
  }
  const warned = vi.spyOn(console, "warn"), sentAt = Date.now();
  const { turnId } = await send(resume);
  const done = await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId, 40_000) as unknown as { ok: boolean };
  const events = (recorder.events as unknown as Array<Record<string, any>>).filter(e => e.turnId === turnId);
  return {
    ok: done.ok,
    tookMs: Date.now() - sentAt,
    letGo: warned.mock.calls.map(call => /mount unavailable mount="([^"]+)"/.exec(String(call[0]))?.[1]).filter(Boolean),
    engines: readFileSync(spawns, "utf8").split("\n").filter(Boolean).length,
    startLimits: readFileSync(rpc, "utf8").match(/startupTimeoutMs/g) ?? [],
    told: /\[Murage: the tools for [^\]]*? are missing from this turn/.exec(readFileSync(rpc, "utf8"))?.[0],
    prompted: readFileSync(rpc, "utf8").includes('"session/prompt"'),
    calls: readFileSync(tools, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).text),
    notices: events.filter(e => e.type === "item.started" && String(e.title).startsWith("Murage couldn't use")).map(e => e.title),
    chip: events.find(e => e.type === "item.completed" && e.itemId === `mcp-wait-${turnId}`)?.ok,
  };
}

it("the owner's first message has Murage's tools beside an added server that never lists its own, and the notice names that one", async () => {
  const r = await firstTurn({ agents: LISTS, memory: LISTS, custom: { added: HANGS } });
  expect(r).toMatchObject({ ok: true, calls: ["ECHO"], notices: ["Murage couldn't use the added (it did not answer) for this reply."], letGo: ["added"], chip: false, told: "[Murage: the tools for added (it did not answer) are missing from this turn" });
  expect(r.tookMs).toBeLessThan(19_000);
}, 60_000);
it("a delegated turn beside that server starts, with Murage's tools", async () => {
  expect(await firstTurn({ agents: LISTS, memory: LISTS, custom: { added: HANGS }, delegated: true })).toMatchObject({ ok: true, prompted: true, calls: ["ECHO"], letGo: ["added"] });
}, 60_000);
it("an added server that did answer is kept; only the one that did not is let go", async () => {
  expect(await firstTurn({ agents: LISTS, custom: { good: LISTS, stuck: HANGS } }))
    .toMatchObject({ ok: true, calls: ["ECHO"], notices: ["Murage couldn't use the stuck (it did not answer) for this reply."] });
}, 60_000);
it("a browser that never lists its tools does not cost the owner Murage's tools", async () => {
  expect(await firstTurn({ agents: LISTS, memory: LISTS, browser: HANGS })).toMatchObject({ ok: true, calls: ["ECHO"], notices: ["Murage couldn't use the browser for this reply."] });
}, 60_000);
it("Murage's memory never answers: bot messaging still works, and the notice names memory only", async () => {
  expect(await firstTurn({ agents: LISTS, memory: HANGS })).toMatchObject({ ok: true, calls: ["ECHO"], notices: ["Murage couldn't use the memory for this reply."] });
}, 60_000);
// The next four: red on the first version of this change, which waited longer and let go of too much.
it("no wait is added past the turn's own: an engine that never registers the answered servers does not hold the turn", async () => {
  const r = await firstTurn({ agents: LISTS, memory: LISTS }, { FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ agents: 600_000 }) });
  // 15 s here in 1.0.26; the first version of this change asked for 4 s more.
  expect(r.tookMs).toBeLessThan(19_000);
  // No server stayed silent, so the turn's own check decides, as in 1.0.26: the unregistered one is let go and named.
  expect(r).toMatchObject({ ok: true, letGo: ["agents"], notices: ["Murage couldn't use the messaging other bots for this reply."] });
}, 60_000);
// Every server answered, but Fuigo never registers one of Murage's own (memory is mounted under a name of its own, so it is "all but agents").
const UNREGISTERED: Array<[string, string, Record<string, string>]> = [
  ["agents", "messaging other bots", { FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ agents: 600_000 }) }],
  ["memory", "memory", { FAKE_ACP_MCP_LIST: "all:initializing", FAKE_ACP_MCP_LIST_OVERRIDE: JSON.stringify({ agents: "ready" }) }],
];
it.each(UNREGISTERED)("no server stayed silent, delegated turn: refused without a registered %s, as in 1.0.26", async (_name, _label, engine) => {
  expect(await firstTurn({ agents: LISTS, memory: LISTS, delegated: true }, engine)).toMatchObject({ ok: false, prompted: false, calls: [], letGo: [] });
}, 60_000);
it.each(UNREGISTERED)("no server stayed silent, the owner's turn: goes on without the unregistered %s and names it, as in 1.0.26", async (_name, label, engine) => {
  expect(await firstTurn({ agents: LISTS, memory: LISTS }, engine)).toMatchObject({ ok: true, notices: [`Murage couldn't use the ${label} for this reply.`] });
}, 60_000);
it.each([["the product's window", undefined], ["MURAGE_MCP_RECOVERY_MS set", "3000"]])("Fuigo keeps its own start limit for Murage's servers: %s", async (_label, recovery) => {
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", recovery);
  expect(await firstTurn({ agents: LISTS, memory: LISTS, custom: { added: LISTS } })).toMatchObject({ ok: true, calls: ["ECHO"], startLimits: [] });
}, 60_000);
it.each([["alone", { added: MUTE }], ["beside one that was asked", { added: MUTE, stuck: HANGS }]] as Array<[string, Record<string, string>]>)("an added server Fuigo has not asked for its tools yet stays connected, as in 1.0.26: %s", async (_label, custom) => {
  const r = await firstTurn({ agents: LISTS, custom });
  expect(r.ok).toBe(true);
  expect(r.notices).toEqual(["Murage couldn't use the messaging other bots for this reply."]);
}, 60_000);
it("Grok lets go of the same servers as in 1.0.26", async () => {
  expect(await firstTurn({ agents: LISTS, custom: { added: HANGS }, grok: true })).toMatchObject({ ok: true, notices: ["Murage couldn't use the messaging other bots for this reply."] });
}, 60_000);
it.skipIf(process.platform === "win32")("a server let go for one reply is tried again on the next message", async () => {
  vi.stubEnv("MURAGE_ACP_POOL", "1"); setWarmAcpReuseSource(() => ({ warmAcpReuse: true })); setWarmS2rSource(() => ({ warmS2r: true }));
  const r = await firstTurn({ agents: LISTS, custom: { added: SWITCH }, hungFirst: true }, { FAKE_ACP_MCP_BATCH: "1", FAKE_ACP_PSCOPE_MCP_CALL: "added:proof_echo" });
  expect(r).toMatchObject({ ok: true, calls: ["ECHO"], notices: [] });
  expect((recorder!.events as unknown as Array<Record<string, any>>).filter(e => String(e.title).startsWith("Murage couldn't use")).map(e => e.title)).toContain("Murage couldn't use the added (it did not answer) for this reply.");
}, 90_000);
it.skipIf(process.platform === "win32")("a kept engine whose memory stops answering is replaced, and the new one still has bot messaging", async () => {
  // As in the product (4 s of 20 s), the check of the kept tools ends before the message's own window does.
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "9000");
  vi.stubEnv("MURAGE_ACP_POOL", "1"); setWarmAcpReuseSource(() => ({ warmAcpReuse: true })); setWarmS2rSource(() => ({ warmS2r: true }));
  expect(await firstTurn({ agents: LISTS, memory: SWITCH, keptFirst: true })).toMatchObject({ ok: true, engines: 2, calls: ["ECHO"], notices: ["Murage couldn't use the memory for this reply."] });
}, 90_000);
it("a server that answers tools/list with an error does not keep the silent one connected, and is not let go itself", async () => {
  expect(await firstTurn({ agents: LISTS, custom: { toolless: ERRORS, stuck: HANGS } })).toMatchObject({ ok: true, calls: ["ECHO"], letGo: ["stuck"], notices: ["Murage couldn't use the stuck (it did not answer) for this reply."] });
}, 60_000);
it.skipIf(process.platform === "win32")("Murage's own check of a kept engine's tools is not Fuigo asking: a memory the new engine never got to ask is treated as in 1.0.26", async () => {
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "9000");
  vi.stubEnv("MURAGE_ACP_POOL", "1"); setWarmAcpReuseSource(() => ({ warmAcpReuse: true })); setWarmS2rSource(() => ({ warmS2r: true }));
  expect(await firstTurn({ agents: LISTS, memory: ONCE, keptFirst: true })).toMatchObject({ ok: true, engines: 2, notices: ["Murage couldn't use the messaging other bots and memory for this reply."] });
}, 90_000);
// Guards, green before the change too.
it("guard: a delegated turn whose memory never answers is still refused, and its memory is not let go", async () => {
  expect(await firstTurn({ agents: LISTS, memory: HANGS, custom: { added: HANGS }, delegated: true })).toMatchObject({ ok: false, prompted: false, calls: [], letGo: [] });
}, 60_000);
it("guard: a delegated turn whose own agents server never answers is still refused", async () => {
  expect(await firstTurn({ agents: HANGS, custom: { added: LISTS }, delegated: true })).toMatchObject({ ok: false, prompted: false, calls: [], letGo: [] });
}, 60_000);
it("guard: every server ready costs no wait and shows no notice", async () => {
  const r = await firstTurn({ agents: LISTS, memory: LISTS, custom: { added: LISTS } });
  expect(r).toMatchObject({ ok: true, calls: ["ECHO"], notices: [], chip: undefined });
  expect(r.tookMs).toBeLessThan(3_000);
}, 60_000);
it("guard: an added server that is slow to list while Murage's tools are usable stays connected", async () => {
  expect(await firstTurn({ agents: LISTS, custom: { added: HANGS } }, { FAKE_ACP_MCP_LIST_SLOW: JSON.stringify({ added: 600_000 }) }))
    .toMatchObject({ ok: true, calls: ["ECHO"], notices: [], chip: false });
}, 60_000);
