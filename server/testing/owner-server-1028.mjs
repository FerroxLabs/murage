// An owner's MCP server that starts, speaks or stops in one unusual way (argv[2]); everything else about it is ordinary.
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [mode, switchFile] = process.argv.slice(2);
const raw = text => process.stdout.write(text + (mode === "crlf" ? "\r\n" : "\n"));
const send = value => raw(JSON.stringify({ jsonrpc: "2.0", ...value }));
if (mode === "early-log") send({ method: "notifications/message", params: { level: "info", data: "starting" } });
if (mode === "early-request") send({ id: "s1", method: "roots/list" });
if (mode === "banner") { raw("Server running on stdio"); raw(""); }
if (mode === "exit" || mode === "exit-until" && !existsSync(switchFile)) process.exit(1);
let modern = false, asked = 0, held, refused = false;
const listTools = id => send({ id, result: { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] } });
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id === "s1" && !method && mode === "reuse-id" && ++asked < 2) { send({ id: "s1", method: "roots/list" }); return; }
  if (id === "s1" && !method && mode === "reuse-id") { listTools(held); return; }
  if (method === "server/discover") {
    // An older Python server fails on the unknown method; a current one accepts it and changes to the newer protocol.
    if (mode === "exit-on-discover") process.exit(1);
    if (mode === "modern") { modern = true; send({ id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: true } }, resultType: "complete" } }); return; }
    if (mode === "null-id") { send({ id: null, error: { code: -32600, message: "Invalid Request" } }); return; }
  }
  if (method === "subscriptions/listen") { send({ method: "notifications/subscriptions/acknowledged", params: {} }); return; }
  if (method === "initialize" && modern) { send({ id, error: { code: -32022, message: "initialize is not accepted" } }); return; }
  if (method === "initialize" && mode === "modern-only") {
    send({ id, error: { code: -32022, message: "the initialize handshake is not accepted", data: { supported: ["2026-07-28"], requested: "2025-06-18" } } });
    return;
  }
  // Errors that carry a `supported` list and say nothing about which protocol this server speaks.
  if (method === "initialize" && mode === "init-other-code") { send({ id, error: { code: -32602, message: "bad parameter", data: { supported: ["2026-07-28"] } } }); return; }
  if (method === "initialize" && mode === "init-format-list") { send({ id, error: { code: -32022, message: "bad parameter", data: { supported: ["csv", "json"] } } }); return; }
  if (method === "tools/call" && (mode === "bad-param" || mode === "dated-param") && !refused) {
    refused = true;
    send({ id, error: { code: mode === "bad-param" ? -32602 : -32022, message: "unsupported format", data: { supported: mode === "bad-param" ? ["csv", "json"] : ["2026-08-01"] } } });
    return;
  }
  if (method === "initialize") {
    if (mode === "null-id") send({ id: null, error: { code: -32600, message: "Invalid Request" } });
    if (mode === "unlisted-notification") send({ method: "notifications/tasks/status", params: {} });
    if (mode === "unlisted-request") send({ id: "s1", method: "tasks/get", params: {} });
    if (mode === "stray-answer") send({ id: 987654, result: {} });
    if (mode === "log-line") raw('{"level":"info","msg":"ready"}');
    if (mode === "crlf") send({ method: "notifications/message", params: { level: "info", data: "ready" } });
    if (mode === "bad-answer") { raw(JSON.stringify({ id, result: {} })); return; }
    send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
    if (mode === "banner") raw("connected");
    return;
  }
  if (method === "tools/list" && mode === "silent-list") { writeFileSync(switchFile, "1"); return; }
  if (method === "tools/list" && mode === "reuse-id") { held = id; send({ id: "s1", method: "roots/list" }); return; }
  if (method === "tools/list" && mode === "repeat-id") for (let n = 0; n < 2; n++) send({ id: "s1", method: "roots/list" });
  if (method === "tools/call" && mode === "exit-on-call") process.exit(1);
  if (method === "tools/call" && mode === "bad-call") { raw(JSON.stringify({ id, result: {} })); return; }
  if (method === "tools/list") listTools(id);
  else if (method === "tools/call") send({ id, result: { content: [{ type: "text", text: "noted" }] } });
  else if (id !== undefined && method) send({ id, error: { code: -32601, message: "Method not found" } });
});
