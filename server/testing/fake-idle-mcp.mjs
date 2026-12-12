import { createHash } from "node:crypto";
// A persistent stdio MCP peer for mount/permission configuration fixtures.
// Unlike a nonexistent executable or `node -e ''`, it survives until its
// owning transport closes, and participates in the normal MCP handshake.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.env.FIXTURE_REVISION_RECEIPT) appendFileSync(process.env.FIXTURE_REVISION_RECEIPT, JSON.stringify({ pid: process.pid, startedAt: Date.now(), revision: process.env.FIXTURE_REVISION, ...(process.env.MURAGE_COMMS_TOKEN ? { capability: createHash("sha256").update(process.env.MURAGE_COMMS_TOKEN).digest("hex") } : {}) }) + "\n");
import { createMcpCatalogWriter } from "../mcp-listed.ts";
const catalog = createMcpCatalogWriter();

// `fake-idle-mcp.mjs fixture-memory-tools <call log>`: a memory server stand-in that lists the memory tools and answers each
// tools/call with a fixture text, appending {name, arguments} to the call log (the proof a call reached the server).
const [role, callLog] = process.argv.slice(2);
const memoryTools = role === "fixture-memory-tools" ? ["memory_search", "memory_get", "memory_propose_correction", "thread_search"] : null;

const input = createInterface({ input: process.stdin });
// FIXTURE_OUTLIVE_TRANSPORT=1: a server that keeps running after its transport closes (background work), so only a stop of its
// process tree ends it
if (process.env.FIXTURE_OUTLIVE_TRANSPORT === "1") setInterval(() => undefined, 60_000);
const answer = request => {
  const result = request.method === "tools/call" && memoryTools?.includes(request.params?.name) ? (appendFileSync(callLog, JSON.stringify({ name: request.params.name, arguments: request.params.arguments ?? {} }) + "\n"),
    { content: [{ type: "text", text: `fixture ${request.params.name} answer` }] }) : undefined;
  return { jsonrpc: "2.0", id: request.id, ...(result === undefined ? { error: { code: -32601, message: "Method not found" } } : { result }) };
};
input.on("line", line => {
  const request = JSON.parse(line);
  // A JSON-RPC batch, as an MCP 2025-03-26 server must accept: each call in it runs, one array answers them
  if (Array.isArray(request)) { process.stdout.write(JSON.stringify(request.filter(one => one?.id !== undefined).map(answer)) + "\n"); return; }
  if (request.id === undefined) return;
  // A cold native peer can initialize while never finishing its tool list.
  // Do not publish a catalog marker for a response it has not delivered.
  if (request.method === "tools/list" && process.env.FIXTURE_TOOLS_LIST_HOLD === "1") return;
  const result = request.method === "initialize"
    ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : request.method === "tools/list" ? { tools: (memoryTools ?? []).map((name) => ({ name, description: `fixture ${name}`, inputSchema: { type: "object" } })) }
    : request.method === "tools/call" && memoryTools?.includes(request.params?.name) ? (appendFileSync(callLog, JSON.stringify({ name: request.params.name, arguments: request.params.arguments ?? {} }) + "\n"),
      { content: [{ type: "text", text: `fixture ${request.params.name} answer` }] })
    : request.method === "ping" ? {}
    : undefined;
  const observed = catalog.observeRequest(request);
  void observed.respond({ jsonrpc: "2.0", id: request.id,
    ...(result === undefined ? { error: { code: -32601, message: "Method not found" } } : { result }),
  }).catch(() => { process.exitCode = 1; input.close(); });
});
