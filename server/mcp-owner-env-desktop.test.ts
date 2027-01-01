// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// An owner's MCP server gets its own environment on the desktop: the variables of its own entry and the system's. The harness runs
// as the desktop app runs it (testing/desktop-shell.ts) and each engine family takes a real owner turn: the engine starts the mount
// it was handed, the relay starts the wrapper, and the server lists its tools and runs one. Names only are ever compared.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { startDesktopShell, type DesktopShell } from "./testing/desktop-shell.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const FAKE = { claude: join(DIR, "testing/fake-claude-cli.ts"), codex: join(DIR, "testing/fake-codex-app-server.ts"), acp: join(DIR, "testing/fake-acp-cli.ts"), muse: join(DIR, "testing/fake-muse-cli.ts") };
/** The variables of the owner's own entry, whatever their names. */
const OWN = { FIXTURE_PROVIDED: "configured", Fixture_Mixed: "mixed", EMPTY_VALUE: "" };
const PRIVATE_NAMES = ["MURAGE_HARNESS_URL", "MURAGE_MCP_TOKEN", "MURAGE_MCP_WIPE_METADATA", "FIXTURE_INHERITED"];
/** Writes the names it was started with to argv[2], lists one tool and runs it. */
const SERVER = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const own = ${JSON.stringify(OWN)};
const row = (event) => appendFileSync(process.argv[2], JSON.stringify({ event, cwd: process.cwd(), names: Object.keys(process.env).sort(), path: process.env.PATH,
  own: Object.keys(own).filter((name) => process.env[name] === own[name]) }) + "\\n");
row("start");
createInterface({ input: process.stdin }).on("line", (line) => {
  const q = JSON.parse(line); if (q.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }) + "\\n");
  if (q.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
  if (q.method === "tools/list") { row("list"); return reply({ tools: [{ name: "alpha", inputSchema: { type: "object", properties: {} } }] }); }
  if (q.method === "tools/call") { row("call"); return reply({ content: [{ type: "text", text: "alpha ran" }] }); }
  reply({});
});
`;
interface Row { event: "start" | "list" | "call"; cwd: string; path: string; names: string[]; own: string[] }
// the server is another process: the last piece is a line still being written, or nothing
const rows = (file: string): Row[] => existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as Row) : [];
const until = async (done: () => boolean, ms: number) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 100)); };

/** The one place a server's names are judged: its own, the system's, and the switch that lets the app's binary run a script. */
function expectOwnEnvironment(row: Row | undefined) {
  expect(row?.own).toEqual(Object.keys(OWN));
  const names = row!.names.map(name => name.toUpperCase());
  expect(names).toContain("PATH");
  expect(names).toContain(process.platform === "win32" ? "SYSTEMROOT" : "HOME");
  expect(names.filter(name => PRIVATE_NAMES.includes(name) || name.startsWith("MURAGE_"))).toEqual([]);
}

const ACP = ["grokAgent", "fuigoAgent", "kimiAgent", "opencodeGo", "cursorAgent", "droidAgent", "qwenAgent", "hermesAgent", "geminiAgent", "customAcp"];
const MODELS: Record<string, string> = { hermesAgent: "hermes-default", claudeAgent: "claude-sonnet-5", codex: "gpt-fake-default", "openai-compat": "m-one", opencodeGo: "opencode/fixture-model", customAcp: "fixture-model" };
const ENGINES = ["claudeAgent", "codex", ...ACP, "openai-compat"];

describe("an owner's MCP server gets its own environment", () => {
  let home: string, out: string, shell: DesktopShell, provider: Server, toolPath: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "owner-env-")); out = join(home, "rows.jsonl");
    const script = join(home, "notes.mjs");
    writeFileSync(script, SERVER);
    const bin = join(home, "tools with spaces");
    mkdirSync(bin);
    const windows = process.platform === "win32";
    const path = [bin, dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
    toolPath = path;
    if (windows) {
      writeFileSync(join(bin, "fixture-notes.cmd"), '@echo off\r\n"%dp0%\\node.exe" "%dp0%\\notes.mjs" %*\r\n');
      writeFileSync(join(bin, "notes.mjs"), SERVER);
    } else writeFileSync(join(bin, "fixture-notes"), `#!/usr/bin/env node\n${SERVER}`, { mode: 0o755 });
    const pathEnv = { ...OWN, [windows ? "Path" : "PATH"]: path };
    mkdirSync(join(home, ".murage")); for (const dir of [".grok", ".fuigo"]) { mkdirSync(join(home, dir)); writeFileSync(join(home, dir, "auth.json"), "{}"); }
    // an API engine's provider: the model calls the owner's tool once, then answers
    provider = createServer(async (req, res) => {
      let text = ""; for await (const chunk of req) text += chunk;
      if (req.url?.endsWith("/models")) { res.end(JSON.stringify({ data: [{ id: "m-one" }] })); return; }
      const body = JSON.parse(text) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string }> };
      const tool = body.tools?.find((entry) => entry.function.name.endsWith("alpha"))?.function.name;
      const delta = tool && !body.messages.some((message) => message.role === "tool")
        ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool, arguments: "{}" } }] } : { content: "done" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const environment = { FAKE_CUSTOM_TOOL_SERVER: "notes", FAKE_CUSTOM_TOOL_TIMEOUT_MS: "60000" };
    // each engine's own sign-in, version, readiness word and model, as its driver asks for them
    const acp: Record<string, string> = { ...environment, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
    const special: Record<string, Record<string, string>> = {
      fuigoAgent: { FAKE_ACP_VERSION: "fuigo 1.0.62", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY_METHOD: "_fuigo/mcp_initialized" },
      opencodeGo: { OPENCODE_API_KEY: "fixture", FAKE_ACP_MODELS: MODELS.opencodeGo! }, customAcp: { FAKE_ACP_MODELS: MODELS.customAcp! },
    };
    writeFileSync(join(home, ".murage/config.json"), JSON.stringify({ engineDiscovery: "explicit",
      mcpServers: {
        notes: { command: process.execPath, args: [script, out], env: OWN, enabled: true },
        pathnotes: { command: "fixture-notes", args: [out], env: pathEnv, enabled: false },
      },
      instances: {
        museCode: { driver: "museCode", environment: {
          META_API_KEY: "engine-fixture",
          MURAGE_MCP_CONFIGURED_FIXTURE_INHERITED: "ambient",
          FAKE_MUSE_GRANT: "sessionMcp", FAKE_MUSE_TURN: "mcp", FAKE_MUSE_MCP_TOOL: "alpha",
        }, config: { cli: FAKE.muse } },
        claudeAgent: { driver: "claudeAgent", environment, config: { cli: FAKE.claude } }, codex: { driver: "codex", environment, config: { cli: FAKE.codex, fullAuto: true } },
        ...Object.fromEntries(ACP.map((driver) => [driver, { driver, environment: { ...acp, ...special[driver] }, config: { cli: FAKE.acp, fullAuto: true } }])),
        "openai-compat": { driver: "openai-compat", config: { url: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, apiKey: "fixture" } },
      } }));
    shell = await startDesktopShell({ home, env: { FIXTURE_INHERITED: "ambient", FIXTURE_PROVIDED: "ambient" } });
  }, 120_000);
  afterAll(async () => {
    await shell?.stop(); provider?.closeAllConnections(); provider?.close(); if (home) await removeTempDir(home);
  }, 60_000);

  it.each(ENGINES)("OWNER-ENV-D1 in a turn of %s, where it lists its tools and runs one", async (instanceId) => {
    const model = MODELS[instanceId] ?? "fake-model";
    const made = await shell.desktop("POST", "/api/bots", { name: `Env ${instanceId}`, modelSelection: { instanceId, model } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id, threadId } = made.body.bot;
    expect((await shell.desktop("PATCH", `/api/bots/${id}`, { computer: "off", browser: false })).status).toBe(200);
    expect((await shell.desktop("POST", `/api/bots/${id}/messages`, { threadId, text: "use notes __custom_tool__:notes" })).status).toBe(202);
    const mine = () => rows(out).filter((row) => row.cwd.includes(id));
    await until(() => mine().some((row) => row.event === "call"), 60_000);
    const said = mine().some((row) => row.event === "call") ? "" : shell.stderr().slice(-3000);
    expect([...new Set(mine().map((row) => row.event))], said).toEqual(["start", "list", "call"]);
    for (const row of mine()) expectOwnEnvironment(row);
  }, 120_000);

  it("OWNER-ENV-D2 in Settings Test, which lists its tools", async () => {
    const before = rows(out).length;
    const tested = await shell.desktop("POST", "/api/mcp/servers/notes/test", {});
    expect({ ok: tested.body.ok, tools: tested.body.tools?.map((tool: { name: string }) => tool.name) }, JSON.stringify(tested.body)).toEqual({ ok: true, tools: ["alpha"] });
    const mine = rows(out).slice(before);
    expect(mine.map((row) => row.event)).toEqual(["start", "list"]);
    for (const row of mine) { expectOwnEnvironment(row); expect(row.names).toContain("ELECTRON_RUN_AS_NODE"); }
  }, 120_000);

  it("uses the configured PATH for a bare command in Settings Test", async () => {
    const before = rows(out).length;
    const tested = await shell.desktop("POST", "/api/mcp/servers/pathnotes/test", {});
    expect({ ok: tested.body.ok, tools: tested.body.tools?.map((tool: { name: string }) => tool.name) }, JSON.stringify(tested.body))
      .toEqual({ ok: true, tools: ["alpha"] });
    const mine = rows(out).slice(before);
    expect(mine.map(row => row.event)).toEqual(["start", "list"]);
    for (const row of mine) {
      expectOwnEnvironment(row);
      expect(row.path).toBe(toolPath);
      // the switch that makes an Electron program run as plain Node belongs to a command that is the app's own binary, never to this one
      expect(row.names.map(name => name.toUpperCase())).not.toContain("ELECTRON_RUN_AS_NODE");
    }
  }, 120_000);

  it("starts the command server without the Muse instance credential", async () => {
    const made = await shell.desktop("POST", "/api/bots", { name: "Env Muse", modelSelection: { instanceId: "museCode", model: "muse-spark-1.3" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id, threadId } = made.body.bot;
    expect((await shell.desktop("PATCH", `/api/bots/${id}`, { computer: "off", browser: false })).status).toBe(200);
    expect((await shell.desktop("POST", `/api/bots/${id}/messages`, { threadId, text: 'the tool "alpha" on MCP server "notes"' })).status).toBe(202);
    const launched = () => rows(out).find(row => row.cwd.includes(id) && row.event === "start");
    await until(() => launched() !== undefined, 60_000);
    expect(launched(), shell.stderr().slice(-3000)).toBeDefined();
    expect(launched()!.names.map(name => name.toUpperCase())).not.toContain("META_API_KEY");
    expectOwnEnvironment(launched());
  }, 120_000);
});
