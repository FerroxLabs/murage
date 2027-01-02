#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const scratch = process.env.FIXTURE_SCRATCH;
const note = (file, value) => appendFileSync(join(scratch, file), JSON.stringify(value) + "\n");
const mode = () => existsSync(join(scratch, "mode")) ? readFileSync(join(scratch, "mode"), "utf8") : "";
const out = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
if (!process.argv.includes("stdio")) {
  console.log("fixture 1.0.52");
  process.exit(0);
}
note("engines", process.pid);
note("budgets", process.env.FUIGO_MAX_MCP_OUTPUT_BYTES);
const sessionId = "fixture-session";
const mounts = new Map();

function openShim(spec) {
  const env = Object.fromEntries(spec.env.map(({ name, value }) => [name, value]));
  const child = spawn(spec.command, spec.args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  note("shims", { pid: child.pid, endpoint: env.MURAGE_RELAY_SOCKET });
  const result = new Map();
  let nextId = 0;
  let alive = true;
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", line => {
    const reply = JSON.parse(line);
    result.get(reply.id)?.(reply);
    result.delete(reply.id);
  });
  const closed = new Promise(resolve => child.once("close", () => {
    alive = false;
    if (mounts.get(spec.name) === shim && shim.status === "ready" && !mode().startsWith("new-")) {
      out({ method: "_fuigo/mcp/server_status", params: { sessionId, name: spec.name, status: "failed" } });
    }
    for (const resolve of result.values()) resolve(null);
    result.clear();
    resolve();
  }));
  function ask(method, params) {
    if (!alive) return Promise.resolve(null);
    return new Promise(resolve => {
      const id = ++nextId;
      result.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  const shim = { spec, child, ask, closed, tools: [], status: "starting" };
  void (async () => {
    if (await ask("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } })) {
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const listed = await ask("tools/list", {});
      shim.tools = listed?.result?.tools?.map(tool => tool.name) ?? [];
      shim.status = shim.tools.length ? "ready" : "failed";
      if ([...mounts.values()].every(mount => mount.status !== "starting")) out({ method: "_fuigo/mcp_initialized", params: { sessionId } });
    }
  })();
  return shim;
}

const idle = setInterval(() => {
  if (mode() === "stderr-parked") {
    clearInterval(idle);
    process.stderr.write(readFileSync(join(scratch, "stderr-prior")), () => note("stderr-parked", process.pid));
    return;
  }
  if (mode() !== "parked-call") return;
  clearInterval(idle);
  const shim = mounts.get("agents");
  note("parked", "sent");
  void shim.ask("tools/call", { name: "list_bots", arguments: {} });
}, 20);

async function receive({ id, method, params }) {
  if (Number.isInteger(id) && method) note("requests", id);
  const result = result => out({ id, result });
  switch (method) {
    case "initialize":
      result({ protocolVersion: 1, authMethods: [], agentCapabilities: { _meta: { "fuigo/promptScope": 1 } }, _meta: { agentVersion: "1.0.52" } });
      break;
    case "session/new":
    case "session/load":
      for (const shim of mounts.values()) {
        if (!params.mcpServers.some(spec => JSON.stringify(spec) === JSON.stringify(shim.spec))) {
          mounts.delete(shim.spec.name);
          shim.child.stdin.end();
        }
      }
      for (const spec of params.mcpServers) if (!mounts.has(spec.name)) mounts.set(spec.name, openShim(spec));
      if (mode() === "new-before-prompt" && method === "session/load" && mounts.get("agents")?.status === "ready") {
        const second = openShim(mounts.get("agents").spec);
        await second.closed;
      }
      result({ sessionId });
      break;
    case "_fuigo/mcp/list":
      result({ servers: [...mounts].map(([name, shim]) => ({ name, session: { status: shim.status, tools: shim.tools } })) });
      break;
    case "session/prompt": {
      const text = params.prompt[0]?.text ?? "";
      const promptId = params._meta?.promptId;
      const _meta = { promptId, originPromptId: promptId, background: 0 };
      const shim = mounts.get("agents");
      const name = text.includes("call-agents") ? "list_bots" : text.includes("call-phone") ? "phone_call_result" : undefined;
      const args = name === "phone_call_result" ? { call: "fixture-call" } : {};
      const called = name && shim?.tools.includes(name)
        ? await shim.ask("tools/call", { name, arguments: args, _meta }) : undefined;
      if (mode() === "new-during-prompt") {
        const second = openShim(shim.spec);
        await second.closed;
      }
      note("prompts", { pid: process.pid, names: [...mounts.keys()], tools: shim?.tools ?? [], reply: called?.result?.content?.[0]?.text ?? null });
      if (mode() === "stderr-exit") {
        process.stderr.write(readFileSync(join(scratch, "stderr-exit")), () => process.exit(1));
        return;
      }
      if (mode() === "stderr-reply") {
        await new Promise(resolve => process.stderr.write(readFileSync(join(scratch, "stderr-prior")), resolve));
      }
      const turnNote = update => out({ method: "_fuigo/session_notification", params: { sessionId, _meta, update } });
      out({ method: "session/update", params: { sessionId, _meta,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixture answered." } } } });
      turnNote({ sessionUpdate: "turn_completed", prompt_id: promptId, stop_reason: "end_turn", background: 0 });
      result({ stopReason: "end_turn" });
      break;
    }
    default:
      if (id !== undefined) result({});
  }
}
createInterface({ input: process.stdin }).on("line", line => {
  void receive(JSON.parse(line)).catch(error => { console.error(error); process.exitCode = 1; process.stdin.destroy(); });
}).on("close", () => clearInterval(idle));
