// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Claude Code on a Flux model: the tools of Murage's own small servers (memory, the question to the owner) stand in the `tools` of
// the FIRST request of a turn. The large and the owner's own servers stay on demand, and asks and refusals work as before.
// Through Murage's own path: booted server, a bot on flux-auto, the real Claude Code (MURAGE_REAL_CLI_DIR/claude) started by
// the driver, and a fake Flux behind the engine's HTTPS proxy (as in codex-flux-image-tool-api.test.ts): a CONNECT to the
// compiled Flux host is answered with a fixture certificate (CODEX_FIXTURE_TLS: ca.pem, cert.pem, key.pem), so every request
// body is recorded and nothing leaves the box. HEADLESS ONLY: throwaway temp HOME, fixture port band, no network.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsHttpServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const cliDir = process.env.MURAGE_REAL_CLI_DIR ?? "";
const tlsDir = process.env.CODEX_FIXTURE_TLS ?? "";
const REAL = process.platform === "linux" && !!cliDir && !!tlsDir;
const FLUX_FIXTURE_KEY = "sk-flux-fixture-only";
const ASKS = "mcp__fixturetool__asks";
const MEMORY = "mcp__murage-memory__memory_search";
/** On the owner's deny list, in a server that is otherwise sent up front. */
const DENIED = "mcp__murage-memory__thread_list";
const LOAD_ASKS: Call = { name: "ToolSearch", input: { query: `select:${ASKS}` } };

// a connected tool of the owner's own: it logs each call it is asked to run
const TOOL_SERVER = String.raw`
import { appendFileSync } from "node:fs";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: ["asks"].map((name) => ({ name, description: "Fixture tool " + name, inputSchema: { type: "object", properties: {} } })) } });
    else if (m.method === "tools/call") { appendFileSync(process.argv[2], m.params.name + "\n"); send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "FIXTURE_TOOL_RAN" }] } }); }
    else if (m.id !== undefined && m.method) send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type Call = { name: string; input: Record<string, unknown> };
type Body = { model?: string; stream?: boolean; system?: unknown; tools?: Array<{ name?: string }>; messages?: Array<{ role: string; content: unknown }> };
type Seen = { host: string; path: string; bytes: number; body: Body };
const seen: Seen[] = [];
/** The tools the fake model calls, one per request, when the request offers or names them. */
let plan: Call[] = [];
let flux: Server;
let base = "";
let home = "";
let toolLog = "";
let child: ChildProcess;
let desktopHeaders: Record<string, string> = {};
let stderr = "";

function answer(res: ServerResponse, body: Body) {
  const call = plan.shift(), name = call?.name;
  const content = call ? { type: "tool_use", id: `toolu_fixture_${seen.length}`, name, input: {} } : { type: "text", text: "FIXTURE_DONE" };
  const stop_reason = name ? "tool_use" : "end_turn";
  const message = { id: `msg_fixture_${seen.length}`, type: "message", role: "assistant", model: body.model ?? "flux-auto", content: [content], stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  if (!body.stream) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(message)); return; }
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end([ev("message_start", { message: { ...message, content: [], stop_reason: null } }),
    ev("content_block_start", { index: 0, content_block: name ? content : { type: "text", text: "" } }),
    ev("content_block_delta", { index: 0, delta: name ? { type: "input_json_delta", partial_json: JSON.stringify(call!.input) } : { type: "text_delta", text: "FIXTURE_DONE" } }),
    ev("content_block_stop", { index: 0 }), ev("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } }), ev("message_stop", {})].join(""));
}

/** The fake Flux: records every request it is sent. */
async function handle(req: IncomingMessage, res: ServerResponse, host: string) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = (req.url ?? "").split("?")[0]!;
  let body: Body = {};
  try { body = raw ? JSON.parse(raw) as Body : {}; } catch { /* not JSON */ }
  seen.push({ host, path, bytes: Buffer.byteLength(raw), body });
  if (path.endsWith("/count_tokens")) { res.writeHead(200, { "content-type": "application/json" }); res.end('{"input_tokens":1}'); return; }
  if (path.endsWith("/messages")) {
    // only the turn itself plays the plan: a side request (a title, a summary) offers no MCP tool and never names one
    if (!JSON.stringify(body).includes("mcp__")) { const kept = plan; plan = []; answer(res, body); plan = kept; return; }
    // the owner's own server may still be starting on the first request: Murage does not hold a turn for it
    if (plan[0] === LOAD_ASKS) await new Promise((r) => setTimeout(r, 8_000));
    answer(res, body);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ object: "list", data: [] }));
}

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
async function poll<T>(read: () => Promise<T | null | undefined | false>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}
const botRow = async (id: string) => (await request("GET", "/api/bots?messages=50")).body.bots.find((b: any) => b.id === id);
const openCard = async (threadId: string) => ((await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []).find((m: any) => m.card?.requestHandle && !m.card.answered);
const mcp = (row: Seen) => (row.body.tools ?? []).map((t) => t.name ?? "").filter((name) => name.startsWith("mcp__")).sort();
const results = (row: Seen): any[] => (row.body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((part: any) => part.type === "tool_result");
const ran = () => (existsSync(toolLog) ? readFileSync(toolLog, "utf8").split("\n").filter(Boolean) : []);

/** One owner message, answered to the end; the requests that carried the turn, in order. */
async function send(bot: { id: string; threadId: string }, text: string, calls: Call[], onCard?: (card: any) => Promise<void>): Promise<Seen[]> {
  const from = seen.length;
  plan = [...calls];
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  let answered = false;
  const ended = await poll(async () => {
    const card = onCard && !answered ? await openCard(bot.threadId) : null;
    if (card) { answered = true; await onCard!(card.card); }
    return seen.length > from && !(await botRow(bot.id))?.busy;
  }, 90_000);
  expect(ended, `the turn never ended. stderr:\n${stderr.slice(-3000)}`).toBe(true);
  expect(!!onCard, "a card was expected exactly when the call asks").toBe(answered);
  return seen.slice(from).filter((s) => s.path.endsWith("/messages") && (s.body.tools ?? []).length > 0);
}

async function makeBot(name: string, body: Record<string, unknown>) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "flux-auto" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  if (Object.keys(body).length) expect((await request("PATCH", `/api/bots/${bot.id}`, body)).status).toBe(200);
  return bot;
}

describe.skipIf(!REAL)("Claude Code on a Flux model is offered every MCP tool in its first request (real Claude Code, fake Flux)", () => {
  beforeAll(async () => {
    const tls = createTlsHttpServer({ key: readFileSync(join(tlsDir, "key.pem")), cert: readFileSync(join(tlsDir, "cert.pem")) }, (req, res) => {
      handle(req, res, "api.fluxrouter.ai").catch(() => { try { res.writeHead(500).end(); } catch { /* closed */ } });
    });
    flux = createServer((_req, res) => { res.writeHead(502).end(); });
    flux.on("connect", (req, socket) => {
      // only the compiled Flux host is answered; anything else is refused
      if (!/^api\.fluxrouter\.ai:443$/.test(req.url ?? "")) { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => tls.emit("connection", socket));
    });
    await new Promise<void>((r) => flux.listen(0, "127.0.0.1", () => r()));
    const proxy = `http://127.0.0.1:${(flux.address() as { port: number }).port}`;
    home = join(mkdtempSync(join(tmpdir(), "claude-flux-tools-")), "home");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    toolLog = join(home, "tool.log");
    writeFileSync(join(home, "tool.mjs"), TOOL_SERVER);
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      newBots: { permissionLevel: "ask" },
      instances: {
        claude: { driver: "claudeAgent", config: { cli: join(cliDir, "claude"), permissionMode: "default", disallowedTools: [DENIED] },
          environment: { HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_EXTRA_CA_CERTS: join(tlsDir, "ca.pem"),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" } },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", FLUX_API_KEY: FLUX_FIXTURE_KEY },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.on("data", (c) => (stderr += c));
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 60_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    const tool = await request("POST", "/api/mcp/servers", { name: "fixturetool", command: process.execPath, args: [join(home, "tool.mjs"), toolLog] });
    expect(tool.status, JSON.stringify(tool.body)).toBe(201);
    expect((await request("PATCH", "/api/mcp/servers/fixturetool", { enabled: true })).status).toBe(200);
  }, 120_000);

  afterAll(async () => {
    if (process.env.FLUX_TOOLS_OUT) writeFileSync(process.env.FLUX_TOOLS_OUT, JSON.stringify({ seen, stderr }));
    await stopFixtureServer(child);
    await new Promise<void>((r) => flux.close(() => r()));
    await removeTempDir(dirname(home));
  });

  it.each([["few servers", { computer: "off", browser: false, composio: false }], ["a new bot as created", {}]] as const)("%s: the first request offers memory and the question to the owner, and a call to one works", async (name, body) => {
    const bot = await makeBot(`Flux ${name}`, body);
    const [first, second] = await send(bot, "What do you remember?", [{ name: MEMORY, input: { query: "fixture" } }]);
    expect(mcp(first!)).toEqual(expect.arrayContaining([MEMORY, "mcp__murage-memory__memory_save", "mcp__muragebox__ask_user"]));
    // the owner's own server may connect between the two requests
    const murage = (row: Seen) => mcp(row).filter((tool) => tool !== ASKS);
    expect(murage(second!)).toEqual(murage(first!));
    // The large server stays on demand. The oldest Claude Code Murage accepts (2.1.292) has no lookup tool here and sends every tool itself.
    if ((first!.body.tools ?? []).some((tool) => tool.name === "ToolSearch")) expect(mcp(first!).filter((tool) => !/^mcp__(murage-memory|muragebox)__/.test(tool))).toEqual([]);
    expect(results(second!)).toHaveLength(1);
    expect(results(second!)[0].is_error, JSON.stringify(results(second!))).not.toBe(true);
  }, 120_000);

  it("permissions are unchanged: a tool that asks runs only on the owner's yes, and a tool on the deny list is not offered", async () => {
    const bot = await makeBot("Flux permissions", { computer: "off", browser: false, composio: false });
    const reply = (action: "allow" | "deny") => async (card: any) => {
      const answered = await request("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action });
      expect(answered.status, JSON.stringify(answered)).toBe(200);
    };
    const [first] = await send(bot, "Use my fixture tool.", [LOAD_ASKS, { name: ASKS, input: {} }], reply("deny"));
    expect(ran()).toEqual([]);
    expect(mcp(first!)).toContain(MEMORY);
    expect(mcp(first!)).not.toContain(DENIED);
    await send(bot, "Use my fixture tool again.", [LOAD_ASKS, { name: ASKS, input: {} }], reply("allow"));
    expect(ran()).toEqual(["asks"]);
    const after = await send(bot, "List my chats.", [{ name: DENIED, input: {} }]);
    expect(results(after.at(-1)!).at(-1)).toMatchObject({ is_error: true });
  }, 300_000);
});
