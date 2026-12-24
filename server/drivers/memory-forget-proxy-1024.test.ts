// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// TOOLAUDIT-B H2 (q1024-forgettool): the bot can be asked to forget one memory. Real spawned memory proxy, real HTTP stub for the harness:
//  P1-OFF   with the core off memory_forget is not offered and a call to it sends nothing (MAIN-RULING FORGETOFFER :32233, as 1.0.25);
//  P1-CORE  with the core on, the owner's own mount lists the core's memory_forget as before. P2 and P3 run on that mount.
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

async function rig(extra: Record<string, string> = {}) {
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
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "MURAGE_MEMCORE" && key !== "MURAGE_MEMORY_FORGET")), ...extra, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}`, MURAGE_MEMORY_TOKEN: "fixture-memory-capability" },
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

it("P1-OFF with the core off (MURAGE_MEMCORE unset, the 1.0.26 default) memory_forget is not offered, and a call to it sends nothing", async () => {
  // MAIN-RULING FORGETOFFER (board :32233): with the core off a words forget answers MEMORY_FORGET_WORDS_NEEDS_CORE (memory/forget-one.ts)
  // and a forget by id is not proven, so the tool is not offered, as 1.0.25
  const { seen, rpc } = await rig();
  const names = ((await rpc("tools/list", {})).result?.tools ?? []).map((tool: Json) => tool.name);
  const called = await rpc("tools/call", { name: "memory_forget", arguments: { words: ["fixture phrase"] } });
  expect({ listed: names.includes("memory_forget"), search: names.includes("memory_search"), refused: called.error?.message, sent: seen.length }, "P1-OFF core off: no memory_forget")
    .toEqual({ listed: false, search: true, refused: "Unknown memory tool", sent: 0 });
}, 30_000);

it("P1-CORE control: with the core on, the owner's own mount lists the core's memory_forget (noteIds or phrase) as before", async () => {
  const { rpc } = await rig({ MURAGE_MEMCORE: "1", MURAGE_MEMORY_FORGET: "1" });
  const forget = ((await rpc("tools/list", {})).result?.tools ?? []).find((tool: Json) => tool.name === "memory_forget");
  expect({ properties: Object.keys(forget?.inputSchema?.properties ?? {}).sort(), phrase: String(forget?.description).includes("phrase (one exact phrase") }, "P1-CORE core on unchanged").toEqual({ properties: ["noteIds", "phrase"], phrase: true });
}, 30_000);

it("P2-CALL memory_forget posts the named memory to the harness forget door and returns its answer", async () => {
  // the core-on owner mount, the only one that offers the tool (P1-OFF); the proxy adds the call's one idempotency key there
  const { seen, rpc } = await rig({ MURAGE_MEMCORE: "1", MURAGE_MEMORY_FORGET: "1" });
  const reply = await rpc("tools/call", { name: "memory_forget", arguments: { id: "fixture-memory", version: 1 } });
  expect(seen.map(entry => entry.url), "P2-CALL the forget door").toEqual(["/api/internal/memory/forget"]);
  expect({ ...seen[0].body, idempotencyKey: typeof seen[0].body.idempotencyKey }, "P2-CALL only the named memory").toEqual({ id: "fixture-memory", version: 1, idempotencyKey: "string" });
  expect(seen[0].authorization, "P2-CALL the turn's own credential").toBe("Bearer fixture-memory-capability");
  expect({ isError: reply.result?.isError, text: reply.result?.content?.[0]?.text }, "P2-CALL the bot reads the harness answer").toEqual({ isError: false, text: JSON.stringify(FORGOTTEN) });
}, 30_000);

it("P3-ARGS a memory_forget naming no memory or two at once sends nothing", async () => {
  const { seen, rpc } = await rig({ MURAGE_MEMCORE: "1", MURAGE_MEMORY_FORGET: "1" });
  for (const args of [{}, { handle: "m1", id: "fixture-memory", version: 1 }, { id: "fixture-memory" }]) {
    const reply = await rpc("tools/call", { name: "memory_forget", arguments: args });
    expect(reply.result?.isError, `P3-ARGS refused ${JSON.stringify(args)}`).toBe(true);
    expect(String(reply.result?.content?.[0]?.text), `P3-ARGS ${JSON.stringify(args)} names the argument problem`).toMatch(/^Memory request rejected/);
  }
  expect(seen, "P3-ARGS nothing reached the harness").toEqual([]);
}, 30_000);
