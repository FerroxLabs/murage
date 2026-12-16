// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R6 (MAIN-RULING simplify, SIMPLIFY.md R6): a memory READ that times out, loses its connection, gets an
// unreadable body or cannot read its turn credential is a plain tool error, and the memory tools stay mounted for the rest of the
// turn. On 7ad388774c each of these sealed the mount (memory-proxy.ts:181,201,204 and proxyFetch for a non-retryable call), so a
// memory_save later in the same turn never reached the harness. Real spawned proxy, real HTTP stub. The release door's refusal
// still seals (reserveProxyUpstream, unchanged; memory-proxy.test.ts sealed-lease rows).
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { spawnBoundProxy, boundProxyState } from "../testing/bound-proxy-fixture.ts";

type Json = Record<string, any>;
type ReadAnswer = "hold" | "drop" | "garbage" | "nonobject";
const SAVED = { ok: true, state: "active", id: "fixture-memory" };
const open: { stub: Server; child: ChildProcess }[] = [];
afterEach(async () => {
  for (const { stub, child } of open.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    stub.closeAllConnections();
    await new Promise<void>(resolve => stub.close(() => resolve()));
  }
});

/** A harness stub: reads (search/get) answer `read`; a save answers SAVED. */
async function rig(read: ReadAnswer, credential = true) {
  const paths: string[] = [];
  const stub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      paths.push(String(req.url));
      if (String(req.url).endsWith("/save")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(SAVED)); return; }
      if (read === "drop") { req.socket.destroy(); return; }
      if (read === "garbage") { res.writeHead(200, { "content-type": "application/json" }); res.end("not json"); return; }
      if (read === "nonobject") { res.writeHead(200, { "content-type": "application/json" }); res.end("null"); return; }
      // "hold": never answers; the proxy's own 5 s read deadline ends it.
    });
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("missing fixture port");
  const env: NodeJS.ProcessEnv = { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}` };
  delete env.MURAGE_MEMORY_TOKEN;
  if (credential) env.MURAGE_MEMORY_TOKEN = "fixture-memory-capability";
  const child = await spawnBoundProxy("memory", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], {
    env, stdio: ["pipe", "pipe", "pipe"],
  });
  open.push({ stub, child });
  const pending = new Map<number, (value: Json) => void>();
  let buffered = "", nextId = 1;
  child.stdout!.on("data", chunk => {
    buffered += chunk.toString();
    for (let end; (end = buffered.indexOf("\n")) >= 0;) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Json;
      pending.get(message.id)?.(message); pending.delete(message.id);
    }
  });
  let closed = false;
  child.once("close", () => { closed = true; for (const done of pending.values()) done({ closed: true }); pending.clear(); });
  const call = (name: string, args: Json) => new Promise<Json>(resolve => {
    if (closed) { resolve({ closed: true }); return; }
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });
  return { child, paths, call };
}

const SAVE = { text: "the boat is at pier 4", evidence: [{ quote: "the boat is at pier 4" }], idempotencyKey: "memremove-b-r6" };
const READS = [
  ["memory_search", { query: "pier" }],
  ["memory_get", { handles: [{ id: "fixture-memory", version: 1 }] }],
] as const;
const ROWS: { answer: ReadAnswer; says: string }[] = [
  { answer: "hold", says: "held past the 5 s read deadline" },
  { answer: "drop", says: "dropped connection" },
  { answer: "garbage", says: "unreadable body" },
  { answer: "nonobject", says: "JSON body that is not an object" },
];

for (const [tool, args] of READS) {
  for (const { answer, says } of ROWS) {
    it(`R6: ${tool} with a ${says} is a plain tool error, and a memory_save in the same turn still lands`, async () => {
      const { child, paths, call } = await rig(answer);
      const read = await call(tool, args);
      expect({ sealed: boundProxyState(child).sealed, isError: read.result?.isError }, "the read is a tool error the bot reads; the mount stays open").toEqual({ sealed: false, isError: true });
      const saved = await call("memory_save", SAVE);
      expect({ sealed: boundProxyState(child).sealed, answer: saved.result?.content?.[0]?.text, reachedHarness: paths.some(path => path.endsWith("/save")) },
        "the later save reaches the harness and the bot reads the saved answer").toEqual({ sealed: false, answer: JSON.stringify(SAVED), reachedHarness: true });
    }, 30_000);
  }
}

it("R6: a read with no turn credential is a plain tool error, sends nothing, and the mount stays open", async () => {
  const { child, paths, call } = await rig("hold", false);
  const read = await call("memory_search", { query: "pier" });
  expect({ sealed: boundProxyState(child).sealed, isError: read.result?.isError, sent: paths.length }, "a tool error, nothing sent, mount open").toEqual({ sealed: false, isError: true, sent: 0 });
}, 30_000);
