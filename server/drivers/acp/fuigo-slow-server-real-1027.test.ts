// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The real Fuigo release binary, driven through FuigoAgentDriver against a fixture model and fixture stdio MCP servers on loopback.
// Fuigo registers the tools of every uncached server of a session together, once the slowest one has answered or failed. One slow
// server of the owner's therefore kept Murage's own finished servers at "initializing" with no tools, and the turn's gate then let go
// of Murage's servers instead of the slow one: the model could find agents__ask_user and got "Tool not found".
// Opt-in like fuigo-warm-real-1026.test.ts: FUIGO_REAL_ENGINE_BINARY names the binary, FUIGO_REAL_ENGINE_REQUIRED=1 fails without it.
// The same rows on the fake engine, which run everywhere: fuigo-slow-server-1027.test.ts.
import { createHash } from "node:crypto";
import { fuigoMemoryAliasFor } from "./fuigo-memory-permission.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { channel } from "node:diagnostics_channel";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it as base, vi } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { DATA_DIR, ensureDirs, loadConfig, saveConfig } from "../../config.ts";
import { recordAdmittedEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const BIN = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const REQUIRED = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const it = base.skipIf(!BIN && !REQUIRED);
useOutsideStoreFixture();

/** One stdio server: answers initialize after its delay and files the marker Murage's own servers file after tools/list. */
const MCP = `
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { markMcpListedAfterFlush } from ${JSON.stringify(pathToFileURL(join(__dirname, "../../mcp-listed.ts")).href)};
const [log, name, delay, listDelay, inventory] = process.argv.slice(2);
const empty = inventory === "empty" || inventory === "once" && !existsSync(log);
const say = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ at: Date.now(), pid: process.pid, name, method: m.method }) + "\\n");
  if (m.method === "initialize") setTimeout(() => say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } } }), Number(delay));
  else if (m.method === "tools/list") { await new Promise(resolve => setTimeout(resolve, Number(listDelay))); say({ id: m.id, result: { tools: empty ? [] : [{ name: "proof_echo", description: "Echo fixture", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } }); markMcpListedAfterFlush(); }
  else if (m.method === "tools/call") say({ id: m.id, result: { content: [{ type: "text", text: "ECHO_FROM_" + name }] } });
  else if (m.id !== undefined) say({ id: m.id, result: {} });
}`;

/** Every row its own chat: Murage names an added server that is down once per chat (toldDownServers), and that memory outlives a row. */
let rows = 0;
type Delays = { folder?: "added" | "plain" | "known"; agents: number; memory: number; added?: number; browser?: number; addedList?: number; agentsList?: number; empty?: boolean; trustDuringStartup?: boolean };
async function firstTurn(delays: Delays, audience: "owner" | "non-owner" = "owner", messages = 1) {
  const chat = `slow-${++rows}`;
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  const scratch = join(fixture.info.dataDir, "proof"), cwd = join(scratch, "work"), home = join(fixture.info.dataDir, "real-engine-home");
  mkdirSync(cwd, { recursive: true }); mkdirSync(join(home, ".fuigo"), { recursive: true });
  const script = join(scratch, "fixture-mcp.mjs"), log = join(scratch, "mcp.log");
  writeFileSync(script, MCP); writeFileSync(log, "");
  let trust = 0, offered = false;
  const requests: Array<{ at: number; answers: string[] }> = [];
  const model = createServer(async (req, res) => {
    if (req.method === "GET") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] })); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const messages: Array<{ role: string; content?: unknown }> = body.messages ?? [];
    const answers = messages.slice(messages.map(m => m.role).lastIndexOf("user") + 1).filter(m => m.role === "tool").map(m => JSON.stringify(m.content));
    requests.push({ at: Date.now(), answers });
    const measure = delays.folder && readFileSync(log, "utf8").includes('"method":"initialize"');
    if (measure && requests.length === 1) offered = body.tools?.some((t: any) => t.function?.name === "use_tool") ?? false;
    const message = answers.length ? { role: "assistant", content: "DONE" } : measure ? {
      role: "assistant", content: null, tool_calls: ["agents", fuigoMemoryAliasFor(chat), "browser", ...(delays.folder === "added" ? ["extra"] : [])].map((name, index) => ({
        index, id: "call_" + index, type: "function", function: { name: "use_tool", arguments: JSON.stringify({ tool_name: name + "__proof_echo", tool_input: { text: "hi" } }) },
      })) } : { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: "use_tool", arguments: JSON.stringify({ tool_name: "agents__proof_echo", tool_input: { text: "hi" } }) } }] };
    const frame = { id: "fixture", created: 0, model: body.model, object: "chat.completion.chunk" };
    res.setHeader("content-type", "text/event-stream");
    for (const [delta, finish_reason] of [[message, null], [{}, answers.length ? "stop" : "tool_calls"]]) res.write(`data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  writeFileSync(join(home, ".fuigo", "config.toml"), ['[model."proof-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"`,
    'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""].join("\n"));
  ensureDirs();
  const driver = await FuigoAgentDriver.create({ instanceId: "fuigo-slow", displayName: "Fuigo", enabled: true, config: { cli: BIN, fullAuto: false },
    environment: { ...(delays.folder ? { FUIGO_DEBUG_LOG: "1", RUST_LOG: "info", FUIGO_LOG_FILE: join(home, "startup.log") } : {}), HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only" } });
  const events = recordAdmittedEvents(driver.adapter);
  const answered = new Set<string>();
  const responder = setInterval(() => {
    for (const e of events.events as Array<Record<string, any>>) {
      if (e.type !== "request.opened" || answered.has(e.requestId)) continue;
      if (e.folderTrust && delays.trustDuringStartup && !readFileSync(log, "utf8").includes('"method":"initialize"')) continue;
      if (e.folderTrust && delays.folder && delays.folder !== "known") {
        if (!readFileSync(log, "utf8").includes('"method":"initialize"')) continue;
        trust = Date.now();
      }
      answered.add(e.requestId);
      void driver.adapter.respondToRequest(e.threadId, e.requestId, e.folderTrust ? { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] } : { behavior: "allow" }).catch(() => undefined);
    }
  }, 20);
  const server = (name: string, delay: number, listDelay = 0) => ({ command: process.execPath, args: [script, log, name, String(delay), String(listDelay), delays.empty ? "empty" : "full"], env: {} });
  const send = async (threadId: string, integrations: object) => {
    const sentAt = Date.now();
    const { turnId } = await driver.adapter.sendTurn({ cwd, threadId, model: "proof-fixture", text: "Use the tool.", integrations, hostPowerOwnerTurn: audience === "owner",
      warmIdentity: { botId: "bot-slow", audience, decidedOwner: audience === "owner" },
      // As a real delegation; the trust turn carries no servers.
      ...(audience === "non-owner" && "agents" in integrations ? { requiresAgentsMount: true } : {}) } as never);
    const done = await events.until(e => e.type === "turn.completed" && e.turnId === turnId, 150_000) as unknown as { ok: boolean; stopReason?: string };
    return { sentAt, turnId, done };
  };
  try {
    // The first turn in a folder may open the trust card; it carries no servers and is not measured.
    if (delays.trustDuringStartup) {
      writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { extra: server("extra", 0) } }));
    } else if (delays.folder === "added") writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { extra: server("extra", 1800) } }));
    else if (!delays.folder || delays.folder === "known") await send("trust", {});
    const servers = { agents: server("agents", delays.agents, delays.agentsList), memory: server("memory", delays.memory),
      ...(delays.browser === undefined ? {} : { browser: server("browser", delays.browser) }),
      ...(delays.added === undefined ? {} : { custom: { added: server("added", delays.added, delays.addedList) } }) };
    // Earlier messages of the same chat; the last one is the one measured.
    for (let n = 1; n < messages; n++) await send(chat, servers);
    requests.length = 0;
    const { sentAt, turnId, done } = await send(chat, servers);
    const noticesOf = (of: (id: string) => boolean) => (events.events as Array<Record<string, any>>).filter(e => of(e.turnId) && e.type === "item.started").map(e => String(e.title ?? "")).filter(title => title.startsWith("Murage couldn't use"));
    const result = { delays, audience, ok: done.ok, stopReason: done.stopReason, firstRequestMs: requests[0] ? requests[0].at - sentAt : null, answers: requests.flatMap(r => r.answers),
      notices: noticesOf(id => id === turnId), before: noticesOf(id => id !== turnId), listed: readFileSync(log, "utf8").split("\n").filter(line => line.includes("tools/list")).map(line => JSON.parse(line)).map(l => [l.name, l.at - sentAt]) };
    if (delays.folder) {
      const file = join(home, "startup.log");
      for (const match of (existsSync(file) ? readFileSync(file, "utf8") : "").matchAll(/MCP configs changed during background handshakes \(gen \d+ -> \d+\), discarding|MCP config diff: \d+ retained, \d+ added, \d+ removed/g)) console.info("ENGINE", match[0]);
      const tools = result.answers.map(a => a.match(/ECHO_FROM_(\w+)/)?.[1] ?? "missing").sort();
      const elapsed = result.firstRequestMs;
      const processes = new Set(readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(m => m.name === "agents").map(m => m.pid)).size;
      console.info("ROW", JSON.stringify({ folder: delays.folder, processes, trust: trust && trust - sentAt, offered, tools, elapsed, ok: done.ok }));
      expect({ processes, offered, tools, ok: done.ok, notices: result.notices, timely: elapsed !== null && elapsed < 15000, trust: !!trust })
        .toEqual({ processes: 1, offered: true, tools: ["agents", "browser", ...(delays.folder === "added" ? ["extra"] : []), "memory"], ok: true, notices: [], timely: true, trust: delays.folder !== "known" });
    } else console.info("REAL " + JSON.stringify(result));
    return result;
  } finally {
    clearInterval(responder); events.stop(); await driver.dispose();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}
for (const folder of ["known", "added", "plain"] as const) {
  for (let n = 1; n <= (folder === "known" ? 5 : 20); n++) it(`first message in ${folder} folder ${n}`, async () => {
    const target = process.platform + "-" + process.arch;
    const pin = JSON.parse(readFileSync(join(__dirname, "../../../scripts/fuigo-1.0.54-provenance.json"), "utf8")).packages.find((p: any) => p.target === target);
    expect(createHash("sha256").update(readFileSync(BIN)).digest("hex")).toBe(pin.binarySha256);
    await firstTurn(folder === "known" ? { folder, agents: 0, memory: 0, browser: 0 } : { folder, agents: 3500, memory: 3200, browser: 3000 });
  }, 180_000);
}
const NEVER = 600_000;

it.each([2, 5, 8])("first request after %i seconds", async seconds => {
  const r = await firstTurn({ agents: seconds * 1000, memory: 0 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
  expect(r.firstRequestMs).toBeGreaterThanOrEqual(seconds * 1000);
}, 60_000);

it.each([[1, 0], [2, 0], [1, 5], [2, 5]])("first request with %i interruption(s), group %i", async (closeFirst, group) => {
  const starts: number[] = [];
  const sockets = channel("net.server.socket");
  const observe = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    if (socket.remoteAddress) return;
    socket.prependOnceListener("data", (chunk: Buffer) => {
      if (!chunk.includes('"server":"agents"')) return;
      starts.push(JSON.parse(chunk.toString().split("\n")[0]!).pid);
      if (starts.length <= closeFirst) socket.destroy();
    });
  };
  sockets.subscribe(observe);
  try {
    const r = await firstTurn({ agents: 2_000, memory: group * 1000, ...(group ? { added: 8_000 } : {}) });
    const connections = starts.filter(pid => pid === starts[0]).length;
    expect({ ...r, connections }).toMatchObject(closeFirst === 1
      ? { connections: 2, ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] }
      : { connections: 2, ok: true, notices: ["Murage couldn't use the messaging other bots for this reply."] });
    if (group && closeFirst === 2) expect(starts.slice(2)).toEqual([...new Set(starts.slice(2))]);
    else expect(starts).toHaveLength(2);
    if (group) expect(r.firstRequestMs).toBeGreaterThanOrEqual(8_000);
  } finally { sockets.unsubscribe(observe); }
}, 60_000);

it("the binary is there", () => { expect(existsSync(BIN), "FUIGO_REAL_ENGINE_BINARY").toBe(true); });
it("empty inventories on both required servers never reach the model", async () => {
  vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "5000");
  vi.stubEnv("MURAGE_ACP_MCP_READY_MS", "3000");
  try {
    const r = await firstTurn({ agents: 0, memory: 0, browser: 0, empty: true });
    expect(r.listed.map(([name]) => name)).toEqual(expect.arrayContaining(["agents", "memory"]));
    expect(r).toMatchObject({ ok: false, stopReason: "memory-refused", firstRequestMs: null, answers: [] });
  } finally { vi.unstubAllEnvs(); }
}, 180_000);
it("control: every server up at once, Murage's tool answers on the first message", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
}, 180_000);
it("an added server that never starts: Murage's tool answers on the first message and the owner is told about the added one only", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: NEVER });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: ["Murage couldn't use the added (it did not answer) for this reply."] });
}, 180_000);
it("a browser that never starts holds nothing back", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, browser: NEVER });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")] });
}, 180_000);
it("a delegated turn beside an added server that never starts still starts, with Murage's tools", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: NEVER }, "non-owner");
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")] });
}, 180_000);
it("late registration: Murage's own server needs 12 s, the first message waits for it", async () => {
  const r = await firstTurn({ agents: 12_000, memory: 0 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
}, 180_000);
it("an added server that needs 20 s is waited for, and Murage's tool answers", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 20_000 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
}, 180_000);
it("an added server that needs 48 s, past the wait: Murage's tool still answers on the first message", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 48_000 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")] });
}, 180_000);
it("Murage's own server never starts: the turn runs and the owner is told which one", async () => {
  const r = await firstTurn({ agents: NEVER, memory: 0 });
  expect(r).toMatchObject({ ok: true, notices: ["Murage couldn't use the messaging other bots for this reply."] });
  // Fuigo's own 30 s start limit ends the wait, as in 1.0.26 (30.7 s measured).
  expect(r.firstRequestMs).toBeLessThan(35_000);
}, 180_000);
it("an added server that connects and never lists its tools: Murage's tool answers on the first message", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0, addedList: NEVER });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: ["Murage couldn't use the added (it did not answer) for this reply."] });
}, 180_000);
it("a delegated turn beside an added server that never lists its tools still starts, with Murage's tools", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0, addedList: NEVER }, "non-owner");
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")] });
}, 180_000);
it("an added server that lists its tools after 60 s: Murage's tool answers on the first message", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0, addedList: 60_000 });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")] });
}, 180_000);
it("the second message beside a server that never lists its tools has Murage's tools too, and the owner is not told a second time in the same chat", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0, addedList: NEVER }, "owner", 2);
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], before: ["Murage couldn't use the added (it did not answer) for this reply."], notices: [] });
}, 240_000);
it("a second message with every server up", async () => {
  const r = await firstTurn({ agents: 0, memory: 0, added: 0 }, "owner", 2);
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
}, 180_000);

for (const stream of ["reasoning_content", "content"]) it(`Stop closes a real Fuigo ${stream} stream even if generation continues`, async () => {
  let generated = 0, closedAt = -1;
  const model = createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    for await (const _chunk of req) { /* drain the prompt without retaining it */ }
    res.setHeader("content-type", "text/event-stream");
    res.on("close", () => { closedAt = generated; });
    // The generator, like a proxy that ignores a hang-up, keeps going for three minutes.
    const timer = setInterval(() => {
      if (++generated >= 6000) { clearInterval(timer); res.end(); return; }
      if (!res.destroyed) res.write(`data: ${JSON.stringify({ id: "fixture", created: 0, model: "fixture-model", object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { [stream]: " next" }, finish_reason: null }] })}\n\n`);
    }, 30);
    model.once("close", () => clearInterval(timer));
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const server = { id: "srv_fixture01234", name: "Local", kind: "ollama", apiBase: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, createdAt: 1, updatedAt: 1 };
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const folder = path.join(process.env.MURAGE_DATA_DIR, 'local-models');
    fs.mkdirSync(folder, {recursive:true});
    fs.writeFileSync(path.join(folder, 'local-servers.json'), JSON.stringify({ servers: [${JSON.stringify(server)}] }));
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ instances: { local: {driver:'fuigoAgent', config:{cli:${JSON.stringify(BIN)}}} } }));
  ` });
  try {
    const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
      const r = await fetch(fixture.info.url + "/api/" + path, { method,
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify(body) });
      const value = await r.json() as any;
      expect(r.ok, path + " " + (value.error ?? "")).toBe(true);
      return value;
    };
    const { bot } = await api("bots", { name: "Writer", modelSelection: { instanceId: "local", model: server.id + "::fixture-model" } });
    const path = "bots/" + bot.id;
    await api(path, { computer: "off", browser: false, composio: false }, "PATCH");
    let routineId: string | undefined;
    if (stream === "reasoning_content") {
      const { routine } = await api("routines", { botId: bot.id, name: "Report", prompt: "Write a report", permissionMode: "auto",
        schedule: { type: "once", at: Date.now() - 1000 }, runNow: true });
      routineId = routine.id;
    } else await api(path + "/messages", { threadId: bot.threadId, text: "Write a report" });
    await expect.poll(() => generated, { timeout: 30_000 }).toBeGreaterThan(10);
    const threadId = routineId ? (await api("routines")).runs.find((r: any) => r.routineId === routineId)?.threadId : bot.threadId;
    expect(threadId).toBeTruthy();
    if (routineId) expect(threadId).not.toBe(bot.threadId);
    expect(closedAt).toBe(-1);
    const started = Date.now();
    const result = await api(path + "/interrupt", { threadId });
    await expect.poll(() => closedAt).toBeGreaterThan(0);
    await expect.poll(() => generated).toBeGreaterThan(closedAt);
    console.info("Stopped", stream, { closedAt, generated, ms: Date.now() - started, result });
    expect(result.ok).toBe(true);
    await expect.poll(async () => (await api("bots?messages=0")).bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === threadId)?.busy).toBe(false);
  } finally {
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}, 90_000);

it("trust adds a folder server while the required servers are starting, and the first prompt can use their tools", async () => {
  const r = await firstTurn({ agents: 3500, memory: 3200, browser: 3000, trustDuringStartup: true });
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], notices: [] });
}, 180_000);

it.each([true, false])("first message on the selected model, unlimited %s", async noLimits => {
  ensureDirs();
  const cwd = fixtureBotFolder(), home = join(cwd, "..", "owner"), source = join(home, ".fuigo");
  mkdirSync(source, { recursive: true });
  const apiKey = ["sk", "flux", "fixture"].join("-");
  const previous = loadConfig().flux?.apiKey;
  const posts: string[] = [];
  const model = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "flux-auto", object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (Buffer.concat(chunks).toString().includes("Reply with the number seven")) posts.push(
      req.headers.authorization === "Bearer " + apiKey ? req.url! : "unauthorized");
    res.setHeader("content-type", "text/event-stream");
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "Seven" }, null], [{}, "stop"]])
      res.write(`data: ${JSON.stringify({ id: "fixture", created: 0, model: "flux-auto", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (model.address() as AddressInfo).port;
  const config = ['[model."flux-auto"]', 'model = "flux-auto"', `base_url = "${origin}/selected/v1"`,
    'name = "Offline fixture"', 'env_key = "FUIGO_API_KEY"', 'api_backend = "chat_completions"', ""].join("\n");
  const script = join(home, "server.mjs"), log = join(home, "requests");
  writeFileSync(join(source, "config.toml"), config);
  writeFileSync(script, MCP);
  saveConfig({ flux: { apiKey } });
  const driver = await FuigoAgentDriver.create({ instanceId: "model", displayName: "Fuigo", enabled: true, config: { cli: BIN, fullAuto: false },
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: source, FUIGO_API_BASE_URL: origin + "/default/v1", FUIGO_MODELS_BASE_URL: origin + "/default/v1" } });
  const events = recordAdmittedEvents(driver.adapter);
  const root = join(DATA_DIR, "run", "fuigo-turn-homes");
  const before = new Set(existsSync(root) ? readdirSync(root) : []);
  const homes = () => existsSync(root) ? readdirSync(root).filter(name => !before.has(name)) : [];
  const starts: string[][] = [];
  const unsubscribe = driver.adapter.onEvent(event => {
    if (event.type === "request.opened" && event.folderTrust)
      void driver.adapter.respondToRequest(event.threadId, event.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] });
  });
  try {
    const { turnId } = await driver.adapter.sendTurn({ cwd, threadId: "selected", model: "flux-auto", text: "Reply with the number seven",
      autoApprove: true, fullAccess: true, noLimits, hostPowerOwnerTurn: true, warmIdentity: { botId: "selected", audience: "owner", decidedOwner: true },
      processStarting: () => { starts.push(homes()); return () => {}; },
      integrations: { agents: { command: process.execPath, args: [script, log, "agents", "0", "0", "once"], env: {} } } } as never);
    const done = await events.until(e => e.type === "turn.completed" && e.turnId === turnId, 40_000);
    await driver.adapter.awaitTurnTeardown?.("selected", turnId);
    expect(starts).toHaveLength(2);
    expect.soft(posts).toEqual(["/selected/v1/chat/completions"]);
    expect(done).toMatchObject({ ok: true });
    expect(starts[0]).toHaveLength(noLimits ? 1 : 0);
    expect.soft(starts[1]).toEqual(starts[0]);
    expect(homes()).toEqual([]);
    expect(readFileSync(join(source, "config.toml"), "utf8")).toContain(config.trim());
  } finally {
    unsubscribe(); events.stop(); await driver.dispose();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    saveConfig({ flux: { apiKey: previous ?? "" } });
  }
}, 60_000);
