// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One chat keeps one Claude: owner messages over HTTP on a booted server, the real driver, mount relay and shims. Only the CLI is a
// stand-in (the offline protocol peer); it calls one teammates, one memory and one browser tool in every message over its own shims.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { pidAlive } from "./procs.ts";
import { raiseLevel } from "./testing/raise-level.ts";

type Level = "ask" | "auto" | "full" | "no-limits";
const TOOLS = ["list_bots", "memory_search", "agent_browser_snapshot"];
/** Appends one line per message (level, number, ms from sending to the engine reading the prompt, fresh or kept). */
const TRACE = process.env.KEPT_CLAUDE_TRACE ?? "";

describe.skipIf(process.platform === "win32")("one chat keeps one Claude", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : undefined) as any };
  };
  type Row = { pid: number; event: string; text?: string; tool?: string; answer?: string; wall?: number };
  const wire = (): Row[] => { const file = join(fixture.info.dataDir, "claude-wire.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };
  const poolLines = (threadId: string) => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(threadId) && /^claude (close|dispatch|leftover)|^warm pool/.test(line)).join("\n");

  beforeAll(async () => {
    const peer = new URL("./drivers/claude-s2-protocol-cli.fixture.mjs", import.meta.url).href;
    const hide = new URL("../shared/win-hide-child-process.mjs", import.meta.url).href;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
import { registerHooks } from 'node:module';
const fs = await import('node:fs'); const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ['#!/bin/sh', 'echo "agent-browser ${AGENT_BROWSER_VERSION}"', ''].join('\\n'), { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
let peer = fs.readFileSync(new URL(${JSON.stringify(peer)}), 'utf8').replaceAll('"../../shared/win-hide-child-process.mjs"', ${JSON.stringify(JSON.stringify(hide))})
  .replace('process.env.FAKE_CLAUDE_S2_PROTOCOL_LOG', JSON.stringify(path.join(dataDir, 'claude-wire.jsonl'))).replace('at: performance.now()', 'wall: Date.now()');
// as Claude does, a resumed conversation keeps its session id
peer = peer.replace('session_id: \`offline-\${process.pid}\`', 'session_id: args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1]');
const from = peer.indexOf('  const result = await'), to = peer.indexOf('  out({ type: "result"');
peer = peer.slice(0, from) + \`
  for (const wanted of ${JSON.stringify(TOOLS)}) for (const server of Object.keys(servers)) {
    const tool = (await get(server).ready).find(entry => entry.name === wanted);
    if (!tool) continue;
    const result = await get(server).request("tools/call", { name: wanted, arguments: wanted === "memory_search" ? { query: "fixture" } : {} });
    log({ event: "tool", tool: wanted, answer: result.isError ? "refused" : result.content?.[0]?.text ?? "" });
  }
  out({ type: "assistant", message: { content: [{ type: "text", text: "KEPT_FIXTURE_OK" }] } });
\` + peer.slice(to);
const cli = path.join(dataDir, 'offline-claude.mjs');
fs.writeFileSync(cli, peer, { mode: 0o755 });
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.features) delete cfg.features.warmS2r;
cfg.instances.keptClaude = { driver: 'claudeAgent', displayName: 'Kept Claude', config: { cli } };
fs.writeFileSync(file, JSON.stringify(cfg));
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [{ name: 'agent_browser_snapshot', description: 'Read the page', inputSchema: { type: 'object', properties: {} } }] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '', connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    return { format: 'module-typescript', shortCircuit: true, source: source.replace('export function agentBrowserIntegration(', 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }' };
  }
  return nextLoad(url, context);
} });
` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  async function setLevel(id: string, level: Level) {
    const answer = level === "full" || level === "no-limits"
      ? await raiseLevel(api, id, { autoApprove: true, fullAccess: true, noLimits: level === "no-limits", ...(level === "no-limits" ? { acknowledgeNoLimits: true } : { acknowledgeFullAccess: true }) })
      : await api("PATCH", `/api/bots/${id}`, { autoApprove: level === "auto", fullAccess: false, noLimits: false });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  }
  async function makeBot(level: Level) {
    const created = await api("POST", "/api/bots", { name: `Kept ${level}`, modelSelection: { instanceId: "keptClaude", model: "sonnet" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", composio: false })).status).toBe(200);
    await setLevel(created.body.bot.id, level);
    return created.body.bot as { id: string; threadId: string };
  }
  /** One owner message, sent and answered; the process that read it and what its tools said. */
  async function say(bot: { id: string; threadId: string }, text: string) {
    const from = wire().length, sent = Date.now();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(async () => {
      const now = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id);
      return [now.tasks.find((task: any) => task.threadId === bot.threadId)?.busy, wire().slice(from).filter(row => row.event === "prompt").length];
    }, { timeout: 60_000, interval: 50 }).toEqual([false, 1]);
    const rows = wire().slice(from), prompt = rows.find(row => row.event === "prompt")!;
    return { pid: prompt.pid, ms: prompt.wall! - sent, tools: rows.filter(row => row.event === "tool").map(row => [row.tool, row.answer]) };
  }
  const answered = (turn: { tools: Array<Array<string | undefined>> }, log: string) => {
    expect(turn.tools.map(([tool]) => tool), log).toEqual(TOOLS);
    for (const [, answer] of turn.tools) expect(answer, log).not.toMatch(/^(refused)?$/);
    expect(turn.tools[2]![1], log).toContain("Fixture page");
  };
  let seq = 0;
  const desk = async (state?: "locked" | "asleep") => expect((await api("POST", "/api/presence", { clientId: "desk_test", seq: ++seq, visible: state === undefined, ...(state ? { state } : {}) })).status).toBe(204);

  it.each(["ask", "auto", "full", "no-limits"] as const)("three messages at %s, the screen locked in between, run on one engine and every tool answers", async level => {
    const bot = await makeBot(level);
    const turns = [await say(bot, "first message")];
    await desk("locked"); await desk();
    turns.push(await say(bot, "second message"));
    await desk("asleep"); await desk();
    turns.push(await say(bot, "third message"));
    if (TRACE) for (const [i, turn] of turns.entries()) appendFileSync(TRACE, `${level}\t${i + 1}\t${turn.ms}\t${turn.pid === turns[i - 1]?.pid ? "kept" : "fresh"}\n`);
    const log = poolLines(bot.threadId);
    for (const turn of turns) answered(turn, log);
    expect(new Set(turns.map(turn => turn.pid)).size, log).toBe(1);
    expect(log.match(/^claude dispatch .*process=reused/gm), log).toHaveLength(2);
  }, 200_000);

  // Auto and Ask start Claude the same way: what may run is decided by Murage per message (claude-posture-switch.test.ts)
  it.each(["full", "no-limits"] as const)("the level lowered from %s to ask while the screen is locked starts a fresh engine", async level => {
    const bot = await makeBot(level), first = await say(bot, "first message");
    await desk("locked");
    expect(pidAlive(first.pid)).toBe(true);
    await setLevel(bot.id, "ask");
    const next = await say(bot, "next message");
    expect(next.pid, poolLines(bot.threadId)).not.toBe(first.pid);
    await expect.poll(() => pidAlive(first.pid), { timeout: 15_000 }).toBe(false);
  }, 200_000);

  it("deleting the bot ends its kept engine", async () => {
    const bot = await makeBot("auto"), first = await say(bot, "first message");
    await desk("locked"); await desk();
    expect((await say(bot, "second message")).pid).toBe(first.pid);
    expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBeLessThan(300);
    await expect.poll(() => pidAlive(first.pid), { timeout: 15_000 }).toBe(false);
  }, 200_000);
});
