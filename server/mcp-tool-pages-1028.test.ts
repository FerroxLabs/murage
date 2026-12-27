// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// Settings counted only the first page of a server's tools: a server with 30 tools on three pages read "10+". The count
// now takes every page, on each of the paths Settings has: a command server, a link server over HTTP and over the older
// SSE transport, and the chat path a saved link is tested on. The reading has a limit, and past it the plus sign stays.
import { mkdtempSync, writeFileSync } from "node:fs";
import http, { type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "./config.ts";
import { testRemoteServerAsChat } from "./mcp-chat-path-test.ts";
import { probeMcpServer, type McpProbeResult } from "./mcp-probe.ts";
import type { StoredRemoteMcpServer } from "./mcp-registry.ts";
import { probeRemoteMcp } from "./remote-mcp-client.ts";
import { RemoteSseSessions } from "./remote-mcp-sse-sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

/** How the fixture pages: "three" = 10 tools on each of three pages; "break" = the second page is refused;
 * "same" = the cursor is ignored, the first page comes back every time; "endless" = one new tool a page, for ever; "untidy" = one page that
 * names a tool twice and has two entries without a name. */
type Mode = "three" | "break" | "same" | "endless" | "untidy";
const PAGE = `(mode, cursor) => {
  const at = Number(cursor ?? 0);
  if (mode === "break" && at > 0) return { error: { code: -32603, message: "no such page" } };
  if (mode === "untidy") return { result: { tools: ["tool_0", "tool_0", "", "  ", "tool_1"].map((name) => ({ name, inputSchema: { type: "object" } })) } };
  const from = mode === "same" ? 0 : at;
  const size = mode === "endless" ? 1 : 10;
  const tools = Array.from({ length: size }, (_, i) => ({ name: "tool_" + (from * size + i), inputSchema: { type: "object" } }));
  const more = mode === "same" ? "1" : mode === "endless" || at < 2 ? String(at + 1) : undefined;
  return { result: { tools, ...(more ? { nextCursor: more } : {}) } };
}`;
const page = new Function(`return ${PAGE}`)() as (mode: Mode, cursor?: string) => Record<string, unknown>;
const HELLO = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "paged", version: "1" } };

let dir = "";
let command = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tool-pages-1028-"));
  command = join(dir, "paged.mjs");
  writeFileSync(command, `import { createInterface } from "node:readline";
const page = ${PAGE};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const say = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\\n");
  if (method === "initialize") say({ result: ${JSON.stringify(HELLO)} });
  if (method === "tools/list") say(page(process.env.PAGED_MODE, params?.cursor));
});
`);
});
afterAll(() => removeTempDir(dir));

let close: (() => Promise<void>) | undefined;
let asked = 0;
afterEach(async () => { await close?.(); close = undefined; asked = 0; });

/** A link server on 127.0.0.1: /mcp answers a POST itself, /sse is the older transport that posts to /messages. */
async function serve(mode: Mode): Promise<string> {
  let events: ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sse") {
      events = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (!body) { res.writeHead(404).end(); return; }
      const { id, method, params } = JSON.parse(body) as { id?: unknown; method: string; params?: { cursor?: string } };
      if (method === "tools/list") asked += 1;
      const answer = method === "initialize" ? { result: HELLO } : method === "tools/list" ? page(mode, params?.cursor)
        : id === undefined ? null : { error: { code: -32602, message: "Unknown tool" } };
      const text = answer && JSON.stringify({ jsonrpc: "2.0", id, ...answer });
      if (req.url === "/messages") {
        res.writeHead(202).end();
        if (text) events?.write(`event: message\ndata: ${text}\n\n`);
        return;
      }
      if (!text) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(text);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  close = () => new Promise((done) => { events?.end(); server.closeAllConnections(); server.close(() => done()); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ways: Array<[string, (mode: Mode) => Promise<McpProbeResult>]> = [
  ["a command server", (mode) => probeMcpServer({ command: process.execPath, args: [command], env: { PAGED_MODE: mode }, enabled: false }, 8_000)],
  ["a link server over HTTP", async (mode) => probeRemoteMcp({ url: `${await serve(mode)}/mcp`, confirmed: "this-computer", transport: "http" })],
  ["a link server over the older SSE transport", async (mode) => probeRemoteMcp({ url: `${await serve(mode)}/sse`, confirmed: "this-computer", transport: "sse" })],
  ["a saved link on the path a chat uses", async (mode) => {
    const entry = { url: `${await serve(mode)}/mcp`, transport: "http", local: "this-computer", enabled: true, auth: "none", headers: {} } as unknown as StoredRemoteMcpServer;
    return testRemoteServerAsChat({ mcpServers: { paged: entry } } as unknown as AppConfig, "paged", entry, { sseSessions: new RemoteSseSessions(), postTokenRejected: () => false });
  }],
];

/** What Settings makes its number from (src/lib/mcp-add-flow.ts probeToolCount: the count, with a plus when there are more). */
const size = (probe: { tools: unknown[]; toolsTotal?: number; toolsMore?: true }) => ({ count: probe.toolsTotal ?? probe.tools.length, more: probe.toolsMore === true });

describe.each(ways)("the tool count of %s", (_name, probe) => {
  it("counts the tools of every page", async () => {
    const result = await probe("three");
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.tools.map((tool) => tool.name)).toEqual(Array.from({ length: 30 }, (_, i) => `tool_${i}`));
    expect(result.ok && size(result)).toEqual({ count: 30, more: false });
  });

  it("keeps a working server working when a later page is refused, and says there are more", async () => {
    const result = await probe("break");
    expect(result.ok && size(result)).toEqual({ count: 10, more: true });
  });

  it("counts a page that comes again once, and stops asking", async () => {
    const result = await probe("same");
    expect(result.ok && size(result)).toEqual({ count: 10, more: true });
    expect(asked).toBeLessThanOrEqual(2);
  });

  it("counts a tool once, and only a tool that has a name", async () => {
    const result = await probe("untidy");
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && size(result)).toEqual({ count: 2, more: false });
  });

  it("stops at the page limit and says there are more", async () => {
    const result = await probe("endless");
    expect(result.ok && size(result)).toEqual({ count: 100, more: true });
    expect(asked).toBeLessThanOrEqual(100);
  });
});
