// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// TOOLAUDIT-B H2 (q1024-forgettool): the bot can be asked to forget one memory. Real spawned memory proxy, real HTTP stub for the harness:
//  P1-LIST  tools/list offers memory_forget (one memory, by handle or id and version) beside the other memory tools.
//  P2-CALL  tools/call memory_forget posts the named memory, and nothing else, to the harness door /api/internal/memory/forget with the
//           turn's own credential, and hands the bot the harness answer (forgettool-1024-api.test.ts drives that door on a started server).
//  P3-ARGS  a call naming no memory, or two at once, is refused by the proxy and sends nothing.
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";

type Json = Record<string, any>;
const FORGOTTEN = { forgotten: true, record: { id: "fixture-memory", version: 1 } };
const open: { stub: Server; child: ChildProcess }[] = [];
afterEach(async () => {
  for (const { stub, child } of open.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    stub.closeAllConnections();
    await new Promise<void>(resolve => stub.close(() => resolve()));
  }
});

async function rig() {
  const seen: { url: string; authorization: string; body: Json }[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      seen.push({ url: String(req.url), authorization: String(req.headers.authorization), body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(FORGOTTEN));
    });
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("missing fixture port");
  const child = await spawnBoundProxy("memory", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], {
    env: { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}`, MURAGE_MEMORY_TOKEN: "fixture-memory-capability" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  open.push({ stub, child });
  const pending = new Map<number, (value: Json) => void>();
  let buffered = "";
  child.stdout!.on("data", chunk => {
    buffered += chunk.toString();
    for (let end; (end = buffered.indexOf("\n")) >= 0;) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Json;
      pending.get(message.id)?.(message); pending.delete(message.id);
    }
  });
  let next = 0;
  const rpc = (method: string, params: Json) => new Promise<Json>(resolve => {
    const id = ++next;
    pending.set(id, resolve);
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  return { seen, rpc };
}

it("P1-LIST the memory proxy offers memory_forget, one memory by handle or by id and version", async () => {
  const { rpc } = await rig();
  const listed = await rpc("tools/list", {});
  const forget = (listed.result?.tools ?? []).find((tool: Json) => tool.name === "memory_forget");
  expect(forget?.name, "P1-LIST memory_forget is offered").toBe("memory_forget");
  // FABLE-DESIGN q1024-forgettool B1: also the words themselves (lines on a real engine hold X; a fact handle is not enough)
  expect(Object.keys(forget.inputSchema.properties).sort(), "P1-LIST names one memory or the words").toEqual(["handle", "id", "version", "words"]);
}, 30_000);

it("P2-CALL memory_forget posts the named memory to the harness forget door and returns its answer", async () => {
  const { seen, rpc } = await rig();
  const reply = await rpc("tools/call", { name: "memory_forget", arguments: { id: "fixture-memory", version: 1 } });
  expect(seen.map(entry => entry.url), "P2-CALL the forget door").toEqual(["/api/internal/memory/forget"]);
  expect(seen[0].body, "P2-CALL only the named memory").toEqual({ id: "fixture-memory", version: 1 });
  expect(seen[0].authorization, "P2-CALL the turn's own credential").toBe("Bearer fixture-memory-capability");
  expect({ isError: reply.result?.isError, text: reply.result?.content?.[0]?.text }, "P2-CALL the bot reads the harness answer").toEqual({ isError: false, text: JSON.stringify(FORGOTTEN) });
}, 30_000);

it("P3-ARGS a memory_forget naming no memory or two at once sends nothing", async () => {
  const { seen, rpc } = await rig();
  for (const args of [{}, { handle: "m1", id: "fixture-memory", version: 1 }, { id: "fixture-memory" }]) {
    const reply = await rpc("tools/call", { name: "memory_forget", arguments: args });
    expect(reply.result?.isError, `P3-ARGS refused ${JSON.stringify(args)}`).toBe(true);
    expect(String(reply.result?.content?.[0]?.text), `P3-ARGS ${JSON.stringify(args)} names the argument problem`).toMatch(/^Memory request rejected/);
  }
  expect(seen, "P3-ARGS nothing reached the harness").toEqual([]);
}, 30_000);
