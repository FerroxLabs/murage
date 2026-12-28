// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The real Fuigo release binary, driven through FuigoAgentDriver against a fixture model and fixture stdio MCP servers on loopback.
// Fuigo registers the tools of every uncached server of a session together, once the slowest one has answered or failed. One slow
// server of the owner's therefore kept Murage's own finished servers at "initializing" with no tools, and the turn's gate then let go
// of Murage's servers instead of the slow one: the model could find agents__ask_user and got "Tool not found".
// Opt-in like fuigo-warm-real-1026.test.ts: FUIGO_REAL_ENGINE_BINARY names the binary, FUIGO_REAL_ENGINE_REQUIRED=1 fails without it.
// The same rows on the fake engine, which run everywhere: fuigo-slow-server-1027.test.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it as base } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { recordAdmittedEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const BIN = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const REQUIRED = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const it = base.skipIf(!BIN && !REQUIRED);
useOutsideStoreFixture();

/** One stdio server: answers initialize after its delay and files the marker Murage's own servers file after tools/list. */
const MCP = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { markMcpListedAfterFlush } from ${JSON.stringify(pathToFileURL(join(__dirname, "../../mcp-listed.ts")).href)};
const [log, name, delay, listDelay] = process.argv.slice(2);
const say = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ at: Date.now(), name, method: m.method }) + "\\n");
  if (m.method === "initialize") setTimeout(() => say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } } }), Number(delay));
  else if (m.method === "tools/list") { await new Promise(resolve => setTimeout(resolve, Number(listDelay))); say({ id: m.id, result: { tools: [{ name: "proof_echo", description: "Echo fixture", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } }); markMcpListedAfterFlush(); }
  else if (m.method === "tools/call") say({ id: m.id, result: { content: [{ type: "text", text: "ECHO_FROM_" + name }] } });
  else if (m.id !== undefined) say({ id: m.id, result: {} });
}`;

/** Every row its own chat: Murage names an added server that is down once per chat (toldDownServers), and that memory outlives a row. */
let rows = 0;
type Delays = { agents: number; memory: number; added?: number; browser?: number; addedList?: number; agentsList?: number };
async function firstTurn(delays: Delays, audience: "owner" | "non-owner" = "owner", messages = 1) {
  const chat = `slow-${++rows}`;
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  const scratch = join(fixture.info.dataDir, "proof"), cwd = join(scratch, "work"), home = join(fixture.info.dataDir, "real-engine-home");
  mkdirSync(cwd, { recursive: true }); mkdirSync(join(home, ".fuigo"), { recursive: true });
  const script = join(scratch, "fixture-mcp.mjs"), log = join(scratch, "mcp.log");
  writeFileSync(script, MCP); writeFileSync(log, "");
  const requests: Array<{ at: number; answers: string[] }> = [];
  const model = createServer(async (req, res) => {
    if (req.method === "GET") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] })); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const messages: Array<{ role: string; content?: unknown }> = body.messages ?? [];
    const answers = messages.slice(messages.map(m => m.role).lastIndexOf("user") + 1).filter(m => m.role === "tool").map(m => JSON.stringify(m.content));
    requests.push({ at: Date.now(), answers });
    const message = answers.length ? { role: "assistant", content: "DONE" } : { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function",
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
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only" } });
  const events = recordAdmittedEvents(driver.adapter);
  const answered = new Set<string>();
  const responder = setInterval(() => {
    for (const e of events.events as Array<Record<string, any>>) {
      if (e.type !== "request.opened" || answered.has(e.requestId)) continue;
      answered.add(e.requestId);
      void driver.adapter.respondToRequest(e.threadId, e.requestId, e.folderTrust ? { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] } : { behavior: "allow" }).catch(() => undefined);
    }
  }, 20);
  const server = (name: string, delay: number, listDelay = 0) => ({ command: process.execPath, args: [script, log, name, String(delay), String(listDelay)], env: {} });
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
    await send("trust", {});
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
    console.info("REAL " + JSON.stringify(result));
    return result;
  } finally {
    clearInterval(responder); events.stop(); await driver.dispose();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}
const NEVER = 600_000;

it("the binary is there", () => { expect(existsSync(BIN), "FUIGO_REAL_ENGINE_BINARY").toBe(true); });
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
  expect(r).toMatchObject({ ok: true, answers: [expect.stringContaining("ECHO_FROM_agents")], before: ["Murage couldn't use the added for this reply."], notices: [] });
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
