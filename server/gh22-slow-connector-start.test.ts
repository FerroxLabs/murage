// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the owner's own command servers' wrapper = server/mcp-wipe-proxy.ts with server/mcp-bridge.ts (KILLLIST-1025 L2, lane
// q1025-kill-mcpstart: no start window of its own); the engine's own bound = the engine (Fuigo: 30 s). Consumer: an owner turn
// with a slow connector.
//
// GH22 (#25, #31, #15 tracked under it): a connector (QuoteFeed) lists 100 tools in Settings, but the bot's conversation finds
// none: the gate line reads `quote-feed:unavailable reasons=quote-feed:handshake-failed tools=...quote-feed:0`, because Murage's
// wrapper let the server go at 10 s. KILLLIST-1025 row 4 / L2 deleted that deadline: the engine's MCP timeout decides; a server
// that never answers is still ended with the bridge, and the turn runs without it (connectors are optional, never forced).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Message } from "./store.ts";

const question = "List your tools, please";
const FIXTURE = join(process.cwd(), "server/testing/fake-slow-start-mcp.mjs");
const DROPPED = 'mount unavailable mount="quote-feed"';
const NOTICE = "Murage couldn't use the quote-feed";

/** A booted server, a new bot on `engine` (the Fuigo driver, or the other ACP driver), the owner's connector `quote-feed` in
 * config.json mcpServers answering `initialize` after `delay`, and one owner turn: POST /api/bots/:id/messages. The fake engine
 * connects to every handed server as a real engine does (FAKE_ACP_MCP_CONNECT) and holds the prompt until the gate file exists,
 * so the turn is still open when the connector finishes starting (or is let go). */
async function slowConnectorTurn(engine: "fuigo" | "acp", delay: string, holdMs: number, engineStartTimeoutMs = 0) {
  const { proofWorld } = await import("./session-proof-world.ts");
  const world = await proofWorld(engine, "none", `{
    const fs=await import('node:fs'),path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
    config.mcpServers={'quote-feed':{command:process.execPath,args:[${JSON.stringify(FIXTURE)}],env:{SLOW_MCP_DELAY_MS:${JSON.stringify(delay)},SLOW_MCP_TOOLS:'100',SLOW_MCP_PID_FILE:path.join(process.env.MURAGE_DATA_DIR,'quote-feed.pid')}}};
    fs.writeFileSync(file,JSON.stringify(config));
    process.env.FAKE_ACP_MCP_CONNECT='1';
    if (${engineStartTimeoutMs} > 0) process.env.FAKE_ACP_MCP_START_TIMEOUT_MS='${engineStartTimeoutMs}';
    process.env.FAKE_ACP_MCP_TIMELINE=path.join(process.env.MURAGE_DATA_DIR,'mcp-timeline.jsonl');
    process.env.FAKE_ACP_MODE='gated-result:text';
    process.env.FAKE_ACP_PROMPT_GATE=path.join(process.env.MURAGE_DATA_DIR,'prompt-gate');
  }`);
  const dataDir = world.fixture.info.dataDir;
  let closed = false;
  try {
    const timeline = () => existsSync(join(dataDir, "mcp-timeline.jsonl"))
      ? readFileSync(join(dataDir, "mcp-timeline.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { event: string; at: number; name?: string; tools?: number }) : [];
    const listed = () => timeline().find(row => row.event === "listed" && row.name === "quote-feed");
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
    // KILLLIST-1025 keep-list, while the prompt is still HELD: the trigger must be seen (the engine's own start timeout closed the
    // silent server, or on base Murage's 10 s let-go), and the owner's connector process must be gone within 5 s of it.
    const pidFile = join(dataDir, "quote-feed.pid");
    for (const spawnedBy = Date.now(); engineStartTimeoutMs > 0 && !existsSync(pidFile) && Date.now() - spawnedBy < 20_000;) await new Promise(r => setTimeout(r, 50));
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : undefined;
    const alive = () => { try { process.kill(pid!, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
    let engineGaveUp = false, letGoSeen = false, gone: boolean | undefined;
    // The pid is a live host process before the trigger, so `gone` below can only turn true by the connector ending.
    const aliveBefore = pid !== undefined && alive();
    if (engineStartTimeoutMs > 0 && pid !== undefined) {
      const letGo = () => (engineGaveUp = timeline().some(r => r.event === "start-timeout" && r.name === "quote-feed")) || world.log().slice(start).includes(DROPPED);
      const waitFrom = Date.now();
      while (Date.now() - waitFrom < engineStartTimeoutMs + 10_000 && !(letGoSeen = letGo())) await new Promise(r => setTimeout(r, 50));
      if (letGoSeen) {
        const letGoAt = Date.now();
        while (Date.now() - letGoAt < 5_000 && alive()) await new Promise(r => setTimeout(r, 50));
        gone = !alive();
        console.log(`KM-K1 goneAfterMs=${gone ? Date.now() - letGoAt : "never"} promptHeld=${!existsSync(join(dataDir, "prompt-gate"))}`);
      }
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
    await world.fixture.close();
    closed = true;
    if (pid !== undefined && alive()) try { process.kill(pid, "SIGKILL"); } catch { /* gone meanwhile */ }
    console.log(`GH22 engine=${engine} delay=${delay} listed=${row ? `${row.tools} tools` : "none"} droppedAfterMs=${droppedAfterMs ?? "none"}\n${log.split("\n").filter(l => /acp mcp gate|mount-relay|ledger refusal/.test(l)).slice(0, 8).join("\n")}`);
    return {
      listedTools: row?.tools, droppedAfterMs, log, spawned: pid !== undefined, aliveBefore, engineGaveUp, letGoSeen, gone,
      reply: after.find(m => m.role === "bot" && m.kind === "text" && m.provenance === "provider" && !m.murageLine && m.text?.trim())?.text,
      notice: JSON.stringify(after).includes(NOTICE),
    };
  } finally { if (!closed) await world.fixture.close(); }
}

it("[GH22-W1] a Fuigo turn keeps the owner's 100-tool connector that needs 15 s to start: its tools reach the engine", async () => {
  const turn = await slowConnectorTurn("fuigo", "15000", 40_000);
  // base: the wrapper let the server go at 10 s, so the engine never got its list (the gate read quote-feed:0)
  expect(turn.droppedAfterMs, "ms from the owner's send to Murage letting the starting connector go").toBeUndefined();
  expect(turn.listedTools, "tools the engine got from the connector").toBe(100);
  expect(turn.notice, "the 'couldn't use the quote-feed' row").toBe(false);
  expect(turn.reply, "the engine's reply").toBe("late reply");
}, 180_000);

it("[KM-W1] a connector that answers at 12 s is offered in the turn on an engine that names no start bound: the engine's own MCP timeout decides, not a 10 s wrapper deadline", async () => {
  const turn = await slowConnectorTurn("acp", "12000", 40_000);
  // base: the wrapper let the server go at 10 s (mcp-bridge.ts BRIDGE_START_MS), so its 100 tools never reached the engine
  expect(turn.listedTools, "tools the engine got from the connector that answered at 12 s").toBe(100);
  expect(turn.droppedAfterMs, "ms from the owner's send to Murage letting the starting connector go").toBeUndefined();
  expect(turn.notice, "the 'couldn't use the quote-feed' row").toBe(false);
  expect(turn.reply, "the engine's reply").toBe("late reply");
}, 180_000);

it("[KM-K1 keep-list, green on base] a connector that never answers is still cleaned up: the engine's own start timeout gives up on it, the turn answers without it, and its process is gone while Murage runs on", async () => {
  const turn = await slowConnectorTurn("acp", "never", 1_000, 12_000);
  expect(turn.listedTools, "tools from a server that never answered").toBeUndefined();
  expect(turn.reply, "the engine's reply").toBe("late reply");
  expect(turn.log).not.toContain("ledger refusal");
  console.log(`KM-K1 engineGaveUp=${turn.engineGaveUp}`);
  expect(turn.spawned, "the owner's connector was started").toBe(true);
  expect(turn.aliveBefore, "the connector's process was alive before the trigger (a pid this test can see end)").toBe(true);
  expect(turn.letGoSeen, "the trigger was observed while the prompt was held (engine start timeout, or Murage's let-go on base)").toBe(true);
  expect(turn.gone, "the never-answering connector's process is gone within 5 s of being let go, prompt still held").toBe(true);
}, 180_000);
