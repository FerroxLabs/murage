import { LEDGER_REFUSAL_LINE } from "../ledger-refusal.ts";
const sealedProxyRefusal = { jsonrpc: "2.0", id: null, error: {
  code: -32099, message: LEDGER_REFUSAL_LINE,
  data: { code: "MEMORY_CONTEXT_REVOKED", terminal: true },
} };
// control migration: real bound proxy ingress; existing assertions retained.
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The host computer's MCP proxy waits for its action however long it works;
// only Stop (MCP cancel, the engine closing the tool) or the harness ending
// the turn for silence ends it. A preload compresses any long deadline the
// proxy might set to 300 ms, so a fixed clock shows up at once.
import type { ChildProcess } from "node:child_process";
import { spawnBoundProxy, boundProxyState } from "../testing/bound-proxy-fixture.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { readMcpCatalog } from "../mcp-listed.ts";

const PROXY = join(dirname(fileURLToPath(import.meta.url)), "host-computer-proxy.ts");

describe("host computer proxy", () => {
  let dir = "";
  let server: Server;
  let port = 0;
  let delayMs = 1_500;
  let received = 0;
  let listReply: unknown = null; // when set, the harness answers with this body instead of a tool-call result
  const closed: IncomingMessage[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "host-proxy-"));
    writeFileSync(
      join(dir, "compress.mjs"),
      "const real = AbortSignal.timeout.bind(AbortSignal);\nAbortSignal.timeout = (ms) => real(ms >= 30000 ? 300 : ms);\n",
    );
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received += 1;
        const request = JSON.parse(body);
        if (request.params?.name === "disconnect") { res.destroy(); return; }
        if (request.params?.name === "withdrawn") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "host-off", cause: request.params.arguments.cause, sent: true }));
          return;
        }
        const timer = setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(listReply ?? { content: [{ type: "text", text: `done ${request.method}` }] }));
        }, delayMs);
        res.on("close", () => {
          clearTimeout(timer);
          if (!res.writableEnded) closed.push(req);
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as any).port;
  });

  afterAll(() => {
    server.close();
    removeTempDirSync(dir);
  });

  const start = async (extraEnv: Record<string, string> = {}) => {
    const child = await spawnBoundProxy("hostComputer", process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(join(dir, "compress.mjs")).href, PROXY], {
      env: {
        ...process.env,
        MURAGE_CONTROL_URL: `http://127.0.0.1:${port}/api/internal/computer-control?botId=b1`,
        MURAGE_CONTROL_TOKEN: "t",
        MURAGE_BOT_ID: "b1",
        MURAGE_THREAD_ID: "th1",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const results = new Map<number, any>();
    let buf = "";
    child.stdout!.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.id != null) results.set(msg.id, msg);
        } catch {
          /* not ours */
        }
      }
    });
    const rpc = (msg: unknown) => child.stdin!.write(JSON.stringify(msg) + "\n");
    return { child, results, rpc };
  };
  const waitFor = async (results: Map<number, any>, id: number, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (results.has(id)) return results.get(id);
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no response for ${id}`);
  };
  const exited = (child: ChildProcess) => new Promise<void>((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once("exit", () => r())));

  it("waits out a slow action instead of giving up on a clock", async () => {
    delayMs = 1_500;
    const { child, results, rpc } = await start();
    rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "click", arguments: {} } });
    const res = await waitFor(results, 1);
    expect(res.result).toEqual({ content: [{ type: "text", text: "done tools/call" }] });
    child.stdin!.end();
    await exited(child);
  }, 20_000);

  it.each(["disable", "restart", "integrity", "quit", "update"])("warns about a sent action after %s", async cause => {
    const { child, results, rpc } = await start();
    try {
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "withdrawn", arguments: { cause } } });
      const { result } = await waitFor(results, 1);
      expect(result, `sent action after ${cause}`).toEqual({
        isError: true, content: [{ type: "text", text: expect.stringContaining("may still have taken effect") }],
      });
    } finally {
      child.stdin!.end();
      await exited(child);
    }
  }, 20_000);

  it("MCP cancel withdraws the action at once and answers nothing", async () => {
    delayMs = 60_000;
    const before = closed.length;
    const { child, results, rpc } = await start();
    const seen = received;
    rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "click", arguments: {} } });
    await expect.poll(() => received, { timeout: 10_000 }).toBe(seen + 1);
    rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    await expect.poll(() => closed.length, { timeout: 5_000 }).toBe(before + 1);
    try {
      rpc({ jsonrpc: "2.0", id: 4, method: "ping" });
      expect(await waitFor(results, 4)).toMatchObject({ result: {} });
      expect(results.has(2)).toBe(false);
      expect(boundProxyState(child)).toMatchObject({ sealed: false, refusals: 0 });
    } finally {
      child.stdin!.end();
      await exited(child);
    }
  }, 20_000);

  it("a lost harness transport seals the mount with one authenticated terminal receipt", async () => {
    const { child, results, rpc } = await start();
    try {
      rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "disconnect", arguments: {} } });
      await exited(child);
      expect(results.has(5)).toBe(false);
      // MAIN RULING INT-CONFLICT-DEFAULT 0058cec1be9 / 6a9dfe7db86.
      expect(boundProxyState(child)).toEqual({ sealed: true, refusals: 1, terminal: sealedProxyRefusal });
    } finally {
      child.stdin!.end();
      await exited(child);
    }
  }, 20_000);

  it("c11-cancel hostComputer: a cancelled tools/list gets no answer and its chain leaves the active set, so the next list certifies", async () => {
    const marker = join(dir, "generation.host");
    delayMs = 200; listReply = { tools: [{ name: "host_click" }] };
    try {
      const { child, results, rpc } = await start({ MURAGE_MCP_LISTED_FILE: marker });
      // the request and its withdrawal arrive together, before the proxy has started on it
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/list" }) + "\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 21 } }) + "\n");
      await new Promise((r) => setTimeout(r, 500));
      rpc({ jsonrpc: "2.0", id: 22, method: "tools/list" });
      const res = await waitFor(results, 22);
      expect(res.result).toEqual({ tools: [{ name: "host_click" }] });
      await new Promise((r) => setTimeout(r, 300));
      expect(results.has(21)).toBe(false);
      expect(readMcpCatalog(marker)).toMatchObject({ complete: true, tools: ["host_click"] });
      child.stdin!.end();
      await exited(child);
    } finally { listReply = null; }
  }, 20_000);

  it("the engine closing the tool withdraws the action in flight", async () => {
    delayMs = 60_000;
    const before = closed.length;
    const { child, rpc } = await start();
    const seen = received;
    rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "click", arguments: {} } });
    await expect.poll(() => received, { timeout: 10_000 }).toBe(seen + 1);
    const t0 = Date.now();
    child.stdin!.end();
    await exited(child);
    expect(Date.now() - t0).toBeLessThan(5_000);
    await expect.poll(() => closed.length, { timeout: 5_000 }).toBe(before + 1);
    expect(boundProxyState(child)).toEqual({ sealed: true, refusals: 1, terminal: sealedProxyRefusal });
  }, 20_000);
});
