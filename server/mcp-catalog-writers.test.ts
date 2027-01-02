import { spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { readMcpCatalog } from "./mcp-listed.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const mounts = ["drivers/agents-proxy.ts", "drivers/memory-proxy.ts", "computer-proxy.ts", "connector-proxy.ts", "drivers/host-computer-proxy.ts", "drivers/unified-browser-proxy.ts", "drivers/phone-jobs-proxy.ts"];
it.each([...mounts.map(file => ({ file, fail: false })), ...["drivers/host-computer-proxy.ts", "drivers/phone-jobs-proxy.ts"].map(file => ({ file, fail: true }))])("T19 actual catalog writer flush $file failure=$fail", async ({ file, fail }) => {
  const root = mkdtempSync(join(tmpdir(), "c11-writer-")), marker = join(root, "generation.mount"), release = join(root, "release"), held = join(root, "held");
  const preload = join(root, "hold.mjs");
  writeFileSync(preload, `import {existsSync,writeFileSync} from 'node:fs';
const write=process.stdout.write.bind(process.stdout);
process.stdout.write=function(chunk,...args){
 let frame;try{const value=JSON.parse(String(chunk));frame=typeof value.frame==='string'?JSON.parse(value.frame):value;}catch{}
 if(Array.isArray(frame?.result?.tools)){
  writeFileSync(${JSON.stringify(held)},'');
  const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);${fail ? "const cb=args.find(x=>typeof x==='function');cb?.(new Error('fixture flush failed'));" : "write(chunk,...args);"}}},5);return true;
 }return write(chunk,...args);
};`);
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const rpc = body ? JSON.parse(body) : {};
    const result = rpc.method === "tools/list" ? { tools: [{ name: "served_tool", description: "Offline fixture", inputSchema: { type: "object", properties: {} } },
      { name: "other_tool", description: "No arguments", inputSchema: { type: "object", additionalProperties: false } } ] } : rpc.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } : { content: [{ type: "text", text: "Offline fixture" }] };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(rpc.jsonrpc ? { jsonrpc: "2.0", id: rpc.id, result } : result));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const role = ({ "drivers/agents-proxy.ts": "agents", "drivers/memory-proxy.ts": "memory", "computer-proxy.ts": "computer", "connector-proxy.ts": "connectors", "drivers/host-computer-proxy.ts": "hostComputer", "drivers/unified-browser-proxy.ts": "unifiedBrowser", "drivers/phone-jobs-proxy.ts": "phoneJobs" } as Record<string, string>)[file]!;
  const child = await spawnBoundProxy(role, process.execPath, ["--import", pathToFileURL(preload).href, fileURLToPath(new URL(file, import.meta.url))], {
    env: { ...process.env, MURAGE_MCP_LISTED_FILE: marker, MURAGE_CONTROL_URL: base, MURAGE_HARNESS_URL: base, MURAGE_CONNECTOR_UPSTREAM_URL: base, MURAGE_CONTROL_TOKEN: "fixture-only", MURAGE_COMMS_TOKEN: "fixture-only", MURAGE_MEMORY_TOKEN: "fixture-only", MURAGE_BOT_ID: "fixture", MURAGE_THREAD_ID: "fixture", MURAGE_PHONE_TOOLS: "phone_calendar_read", MURAGEBOX_BOX_API: base, MURAGEBOX_BOX_ID: "fixture", MURAGEBOX_TOKEN: "fixture-only" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let output = "", stderr = ""; const frames: any[] = [];
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdout.on("data", chunk => { output += chunk; let at: number; while ((at = output.indexOf("\n")) >= 0) { frames.push(JSON.parse(output.slice(0, at))); output = output.slice(at + 1); } });
  const send = (id: number, method: string) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "absent_fixture_tool" } }) + "\n");
  try {
    send(1, "initialize"); await expect.poll(() => frames.some(frame => frame.id === 1) || stderr, { timeout: 10000 }).toBe(true);
    send(2, "tools/call"); await expect.poll(() => frames.some(frame => frame.id === 2), { timeout: 10000 }).toBe(true);
    expect(readMcpCatalog(marker)?.complete).not.toBe(true);
    send(3, "tools/list"); await expect.poll(() => existsSync(held) || stderr, { timeout: 10000 }).toBe(true);
    expect(frames.some(frame => frame.id === 3)).toBe(false);
    expect(readMcpCatalog(marker)?.complete).not.toBe(true);
    writeFileSync(release, "release");
    if (fail) {
      await expect.poll(() => stderr.includes("fixture flush failed") || child.exitCode !== null || child.signalCode !== null, { timeout: 10000 }).toBe(true);
      expect(readMcpCatalog(marker)?.complete).not.toBe(true);
    } else {
      await expect.poll(() => readMcpCatalog(marker)?.complete, { timeout: 10000 }).toBe(true);
      const tools = frames.find(frame => frame.id === 3).result.tools;
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.filter((t: any) => t.inputSchema?.type !== "object" || !t.inputSchema.properties).map((t: any) => t.name)).toEqual([]);
      if (role === "hostComputer" || role === "connectors") {
        expect(tools.find((t: any) => t.name === "other_tool")?.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
      }
      expect(readMcpCatalog(marker)).toMatchObject({ processGeneration: "generation", resources: false });
      expect(readMcpCatalog(marker)?.tools?.slice().sort()).toEqual(tools.map((tool: any) => tool.name).sort());
    }
  } finally { child.kill("SIGTERM"); await closed; await new Promise<void>(resolve => server.close(() => resolve())); removeTempDirSync(root); }
}, 30000);
it.each([
  ["memory", "drivers/memory-proxy", "thread_list", null, /object/i],
  ["computer", "computer-proxy", "scroll", {}, /direction/],
  ["connectors", "connector-proxy", "save", { target: null }, /target/],
  ["connectors", "connector-proxy", "served_tool", {}, /target/],
  ["hostComputer", "drivers/host-computer-proxy", "served_tool", {}, /target/],
  ["unifiedBrowser", "drivers/unified-browser-proxy", "served_tool", {}, /target/],
] as const)("refuses broken arguments before dispatch on %s (%s, %s)", async (role, file, name, args, reason) => {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = raw ? JSON.parse(raw) : {};
    if (rpc.method === "murage/floor-read") return res.end(JSON.stringify({ climb: false }));
    if (role === "computer" && req.url === "/") return res.end(JSON.stringify({ held: false, helpOpen: false }));
    if (rpc.method === "tools/call" || !rpc.method) calls.push(req.url!);
    if (role === "computer") return res.end(JSON.stringify({ exitCode: 0, stdout: "", stderr: "" }));
    const result = rpc.method === "tools/list"
      ? { tools: [{ name, description: "Offline fixture", inputSchema: { type: "object", properties: { target: { type: "object" } }, required: ["target"] } }] }
      : rpc.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} } }
      : { content: [{ type: "text", text: "ran" }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(rpc.jsonrpc ? { jsonrpc: "2.0", id: rpc.id, result } : result));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const child = await spawnBoundProxy(role, process.execPath, [fileURLToPath(new URL(file + ".ts", import.meta.url))], {
    env: { PATH: process.env.PATH, MURAGE_CONTROL_URL: base, MURAGE_HARNESS_URL: base, MURAGE_CONNECTOR_UPSTREAM_URL: base,
      MURAGE_CONTROL_TOKEN: "fixture", MURAGE_MEMORY_TOKEN: "fixture", MURAGE_BOT_ID: "fixture", MURAGE_THREAD_ID: "fixture",
      MURAGEBOX_BOX_API: base, MURAGEBOX_BOX_ID: "fixture", MURAGEBOX_TOKEN: "fixture" },
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = async (id: number, method: string, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await frames.next();
      if (line.done) throw new Error("Proxy closed before answering");
      const frame = JSON.parse(line.value);
      if (frame.id === id) return frame.result;
    }
  };
  try {
    await send(1, "initialize");
    const listed = await send(2, "tools/list");
    expect(listed.tools.map((tool: { name: string }) => tool.name)).toContain(name);
    calls.length = 0;
    const reply = await send(3, "tools/call", { name, arguments: args });
    expect({ calls, reply }).toMatchObject({ calls: [], reply: { isError: true, content: [{ text: expect.stringMatching(reason) }] } });
  } finally {
    child.kill("SIGTERM");
    await closed;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
