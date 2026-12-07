// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-toolgaps2 (TOOLAUDIT-A, q1024-toolaudit-r2): what a Claude turn is offered must match what is served.
// W-IMG: with image generation off in Settings (Images), the server refuses generate_image and the saved prompt-block and
// reference-pack routes with 409, but the agents server still listed them. W-RBC: the turn's --allowedTools pre-allowed
// mcp__agents__request_browser_connection, a tool no agents server lists in any role. Both rows send a real turn through the
// booted server; the fake Claude CLI dumps the argv it was handed and, as the real CLI does, starts the agents server from its
// --mcp-config during the turn and lists its tools (FAKE_CUSTOM_TOOL_SERVER, fake-custom-tool.ts). Synthetic fixture text only;
// loopback, no network.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { IMAGE_LIBRARY_TOOLS } from "../shared/image-library-audience.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const PROXY = join(dirname(fileURLToPath(import.meta.url)), "drivers", "agents-proxy.ts");
let fixture: VerificationServer, headers: Record<string, string>, model = "";
let sequence = 0;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy); };

/** One real owner turn on a fresh bot; the dump of what the engine was launched with. */
async function turnDump(): Promise<{ argv: string[]; agentsEnv: Record<string, string>; agentsTools: string[] }> {
  const bot = (await api("POST", "/api/bots", { name: `Gaps${++sequence}`, modelSelection: { instanceId: "verification", model } })).bot;
  const tag = `TOOLGAPS2_TURN_${sequence}`;
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Please answer briefly. ${tag}` });
  let dump: any;
  await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 30000 }).toBe(true);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  const agentsEnv = dump.mcpConfig?.mcpServers?.agents?.env;
  expect(agentsEnv, "the turn mounted the agents server").toBeTruthy();
  // what the engine saw when it listed the agents server it was handed, this turn
  const log = join(dirname(fixture.fixtureDumpPath), "custom-tool.jsonl");
  const listedThisTurn = (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [])
    .filter((line) => line.server === "agents" && String(line.prompt).includes(tag)).at(-1);
  expect(listedThisTurn?.tools?.length, "the engine listed the agents server this turn").toBeGreaterThan(0);
  return { argv: dump.argv as string[], agentsEnv, agentsTools: listedThisTurn.tools as string[] };
}

/** The real agents proxy, started with the turn's agents env (plus `extra`), asked for tools/list. */
async function listed(agentsEnv: Record<string, string>, extra: Record<string, string> = {}): Promise<string[]> {
  const child = await spawnBoundProxy("agents", process.execPath, [PROXY], { env: { ...process.env, ...agentsEnv, ...extra }, stdio: ["pipe", "pipe", "inherit"] });
  try {
    let buf = "";
    const reply = new Promise<any>((resolve) => child.stdout.on("data", (chunk) => {
      buf += chunk;
      for (const line of buf.split("\n")) { try { const msg = JSON.parse(line); if (msg.id === 2) resolve(msg); } catch { /* partial line */ } }
    }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    return ((await reply).result.tools as Array<{ name: string }>).map((tool) => tool.name);
  } finally { child.kill(); }
}

posixOnly("a Claude turn is offered only what is served", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource:
      "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1'; process.env.FAKE_CUSTOM_TOOL_SERVER='agents'; process.env.FAKE_CUSTOM_TOOL_LOG=process.env.MURAGE_DATA_DIR+'/custom-tool.jsonl';" });
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120000);
  afterAll(async () => { if (fixture) await fixture.close(); });

  it("W-RBC every agents tool the turn pre-allows on --allowedTools is one an agents server lists, in some project role", async () => {
    const { argv, agentsEnv } = await turnDump();
    const allowed = argv.flatMap((arg) => arg.split(/[\s,]+/)).filter((name) => name.startsWith("mcp__agents__")).map((name) => name.slice("mcp__agents__".length));
    expect(allowed.length, "the turn pre-allows agents tools").toBeGreaterThan(0);
    const served = new Set<string>();
    // every role, with every per-turn listing flag on (venue read and post, room share, needs-owner-now, No limits)
    const flags = { MURAGE_VENUE_READ: "1", MURAGE_VENUE_POST: "1", MURAGE_VENUE_POST_PICK: JSON.stringify({ venueId: "fixture-venue" }), MURAGE_ROOM_SHARE: "1", MURAGE_NEEDS_OWNER_NOW: "1", MURAGE_NO_LIMITS: "1" };
    for (const role of ["", "lead", "member", "proposal"]) for (const extra of [{}, flags]) for (const name of await listed(agentsEnv, { MURAGE_PROJECT_ROLE: role, ...extra })) served.add(name);
    expect(allowed.filter((name) => !served.has(name))).toEqual([]);
  }, 120000);

  it("W-IMG with image generation off, the agents server does not list the tools the server refuses, and keeps the ones that answer", async () => {
    const on = (await turnDump()).agentsTools;
    const refused = ["generate_image", ...IMAGE_LIBRARY_TOOLS];
    // control: image generation on (the default), every one of them is listed, so the row cannot pass vacuously
    expect(refused.filter((name) => !on.includes(name))).toEqual([]);
    // switched off for the rest of this suite (switching it back on needs an image connection, which this fixture has none of)
    await api("POST", "/api/images/settings", { enabled: false });
    const off = (await turnDump()).agentsTools;
    expect({ refusedListed: refused.filter((name) => off.includes(name)), answering: ["list_image_models", "resolve_image_reference"].filter((name) => off.includes(name)) })
      .toEqual({ refusedListed: [], answering: ["list_image_models", "resolve_image_reference"] });
  }, 120000);
});
