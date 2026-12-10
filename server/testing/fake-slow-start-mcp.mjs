// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// GH22 fixture: the owner's own command MCP server that is slow to start. It answers `initialize` only SLOW_MCP_DELAY_MS after it
// was spawned (never, when that is "never"), then lists SLOW_MCP_TOOLS tools (100 by default, like the TVControl report).
import { createInterface } from "node:readline";

const never = process.env.SLOW_MCP_DELAY_MS === "never";
const delay = never ? 0 : Number(process.env.SLOW_MCP_DELAY_MS ?? 0);
const count = Number(process.env.SLOW_MCP_TOOLS ?? 100);
const born = Date.now();
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
// SLOW_MCP_PID_FILE: where this server writes its pid, so a test can see it is gone after shutdown. A server that never
// answers also never notices its input closing (as a stuck installer does): only a signal ends it.
if (process.env.SLOW_MCP_PID_FILE) (await import("node:fs")).writeFileSync(process.env.SLOW_MCP_PID_FILE, String(process.pid));
if (never) setInterval(() => {}, 60_000);
const tools = Array.from({ length: count }, (_, i) => ({ name: `tv_tool_${String(i).padStart(3, "0")}`, description: `fixture tool ${i}`, inputSchema: { type: "object", properties: {} } }));

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    if (never) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay - (Date.now() - born))));
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow-start-fixture", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  else if (msg.method === "tools/call") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } });
  else if (msg.method === "ping") send({ jsonrpc: "2.0", id: msg.id, result: {} });
  else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
});
