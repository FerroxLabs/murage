// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the start window of the owner's own command servers = server/custom-mcp-mounts.ts (wipeStartMs, the descriptor) with
// server/mcp-wipe-proxy.ts and server/mcp-bridge.ts (startMs); the engine's own bound = server/drivers/acp/fuigo.ts
// (mcpStartTimeoutMs, read by server/index.ts customIntegrations). Consumer: an owner turn on Fuigo with a slow connector.
//
// GH22 (#25, #31, #15 tracked under it): a connector (TVControl) lists 100 tools in Settings, but the bot's conversation finds
// none: the gate line reads `tvcontrol:unavailable reasons=tvcontrol:handshake-failed tools=...tvcontrol:0`. On the real Fuigo
// 1.0.48 (scratch repro, job dir) a server that answers `initialize` after 25 s gives the engine's discovery (search_tool) 0
// tools, because Murage's wrapper let the server go at 10 s (sized for the Claude CLI's 15 s); Fuigo itself waits 30 s
// (`timeout-30s`). Now a Fuigo turn's wrapper waits up to 25 s; a server that never answers is still let go and the turn runs
// without it (connectors are optional, never forced).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Message } from "./store.ts";

const question = "List your tools, please";
const FIXTURE = join(process.cwd(), "server/testing/fake-slow-start-mcp.mjs");
const DROPPED = 'mount unavailable mount="tvcontrol"';
const NOTICE = "Murage couldn't use the tvcontrol";

/** A booted server, a new bot on `engine` (the Fuigo driver, or the other ACP driver), the owner's connector `tvcontrol` in
 * config.json mcpServers answering `initialize` after `delay`, and one owner turn: POST /api/bots/:id/messages. The fake engine
 * connects to every handed server as a real engine does (FAKE_ACP_MCP_CONNECT) and holds the prompt until the gate file exists,
 * so the turn is still open when the connector finishes starting (or is let go). */
async function slowConnectorTurn(engine: "fuigo" | "acp", delay: string, holdMs: number) {
  const { proofWorld } = await import("./session-proof-world.ts");
  const world = await proofWorld(engine, "none", `{
    const fs=await import('node:fs'),path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
    config.mcpServers={tvcontrol:{command:process.execPath,args:[${JSON.stringify(FIXTURE)}],env:{SLOW_MCP_DELAY_MS:${JSON.stringify(delay)},SLOW_MCP_TOOLS:'100'}}};
    fs.writeFileSync(file,JSON.stringify(config));
    process.env.FAKE_ACP_MCP_CONNECT='1';
    process.env.FAKE_ACP_MCP_TIMELINE=path.join(process.env.MURAGE_DATA_DIR,'mcp-timeline.jsonl');
    process.env.FAKE_ACP_MODE='gated-result:text';
    process.env.FAKE_ACP_PROMPT_GATE=path.join(process.env.MURAGE_DATA_DIR,'prompt-gate');
  }`);
  try {
    const dataDir = world.fixture.info.dataDir;
    const timeline = () => existsSync(join(dataDir, "mcp-timeline.jsonl"))
      ? readFileSync(join(dataDir, "mcp-timeline.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { event: string; at: number; name?: string; tools?: number }) : [];
    const listed = () => timeline().find(row => row.event === "listed" && row.name === "tvcontrol");
    const bot = await world.bot();
    const start = world.log().length;
    await world.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question });
    const sentAt = Date.now();
    // Hold the prompt open while the connector starts: until its tools reached the engine, Murage let it go, or holdMs passed.
    let droppedAfterMs: number | undefined;
    while (Date.now() - sentAt < holdMs && !listed()) {
      if (droppedAfterMs === undefined && world.log().slice(start).includes(DROPPED)) droppedAfterMs = Date.now() - sentAt;
      if (droppedAfterMs !== undefined) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    writeFileSync(join(dataDir, "prompt-gate"), "go");
    await expect.poll(async () => (await world.api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 60_000, interval: 500 }).not.toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1000));
    const { messages } = await world.api("GET", `/api/threads/${bot.threadId}/messages?limit=100`) as { messages: Message[] };
    const asked = messages.findIndex(m => m.role === "user" && m.text === question);
    const after = messages.slice(asked + 1);
    const log = world.log().slice(start);
    if (droppedAfterMs === undefined && log.includes(DROPPED)) droppedAfterMs = Date.now() - sentAt;
    const row = listed();
    console.log(`GH22 engine=${engine} delay=${delay} listed=${row ? `${row.tools} tools` : "none"} droppedAfterMs=${droppedAfterMs ?? "none"}\n${log.split("\n").filter(l => /acp mcp gate|mount-relay|ledger refusal/.test(l)).slice(0, 8).join("\n")}`);
    return {
      listedTools: row?.tools, droppedAfterMs, log,
      reply: after.find(m => m.role === "bot" && m.kind === "text" && m.provenance === "provider" && !m.murageLine && m.text?.trim())?.text,
      notice: JSON.stringify(after).includes(NOTICE),
    };
  } finally { await world.fixture.close(); }
}

it("[GH22-W1] a Fuigo turn keeps the owner's 100-tool connector that needs 15 s to start: its tools reach the engine", async () => {
  const turn = await slowConnectorTurn("fuigo", "15000", 40_000);
  // base: the wrapper let the server go at 10 s, so the engine never got its list (the gate read tvcontrol:0)
  expect(turn.droppedAfterMs, "ms from the owner's send to Murage letting the starting connector go").toBeUndefined();
  expect(turn.listedTools, "tools the engine got from the connector").toBe(100);
  expect(turn.notice, "the 'couldn't use the tvcontrol' row").toBe(false);
  expect(turn.reply, "the engine's reply").toBe("late reply");
}, 180_000);

it("[GH22-W2] a connector that never starts is let go only near Fuigo's own 30 s, and the turn still answers without it (optional)", async () => {
  const turn = await slowConnectorTurn("fuigo", "never", 45_000);
  expect(turn.listedTools, "tools from a server that never answered").toBeUndefined();
  expect(typeof turn.droppedAfterMs, "bounded: Murage let the silent connector go while the turn was held (45 s)").toBe("number");
  expect(turn.droppedAfterMs, "ms until Murage let the silent connector go").toBeGreaterThanOrEqual(20_000);
  // bounded: the 25 s window runs from the engine's initialize, a few seconds after the send (spawn, session setup)
  expect(turn.droppedAfterMs!, "bounded: the wrapper's 25 s from the engine's initialize, not an open wait").toBeLessThan(40_000);
  // never forced: the turn is not refused for an optional connector, and the owner is told plainly
  expect(turn.reply, "the engine's reply").toBe("late reply");
  expect(turn.notice, "the 'couldn't use the tvcontrol' row").toBe(true);
  expect(turn.log).not.toContain("ledger refusal");
}, 180_000);

it("[GH22-C1 regression guard, green on base] an engine that names no longer start bound keeps the wrapper's own 10 s", async () => {
  const turn = await slowConnectorTurn("acp", "15000", 40_000);
  expect(turn.droppedAfterMs, "ms until Murage let the starting connector go").toBeGreaterThanOrEqual(8_000);
  expect(turn.droppedAfterMs!).toBeLessThan(20_000);
  expect(turn.listedTools).toBeUndefined();
  expect(turn.reply, "the engine's reply").toBe("late reply");
}, 180_000);
