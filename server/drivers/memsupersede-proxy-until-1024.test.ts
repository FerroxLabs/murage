// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PEERS 6 (q1024-memsupersede): the bot's own memory tools take `until`. Each row calls the tool over stdio MCP on the real spawned
// memory proxy (server/drivers/memory-proxy.ts handleMessage, the rig of q1024-linuxmem-transport.test.ts) against a real HTTP stub of
// the harness route, and reads what the route was sent: a proxy that refuses or drops the field gives the bot a tool error or sends
// a save with no end (memsupersede-until-1024-api.test.ts covers the route onward). The last row reads the schema the bot is shown.
// Owner: q1024-memsupersede.
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";

type Json = Record<string, any>;
/** What the stub does with one request: a JSON body with a status, a raw body, or a wait before the saved answer. */
type Answer = { status?: number; raw?: string; waitMs?: number; cut?: true };
const SAVED = { ok: true, state: "active", id: "fixture-memory" };
const open: { stub: Server; child: ChildProcess }[] = [];
afterEach(async () => {
  for (const { stub, child } of open.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    stub.closeAllConnections();
    await new Promise<void>(resolve => stub.close(() => resolve()));
  }
});

/** A harness stub answering request i with answers[i] (the last one repeats), and the real memory proxy spawned against it. */
async function rig(answers: Answer[], credential = true, dropUpstreams = 0) {
  const bodies: Json[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const answer = answers[Math.min(bodies.length, answers.length - 1)];
      bodies.push(JSON.parse(raw));
      setTimeout(() => {
        if (res.destroyed) return;
        if (answer.cut) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"ok":tr'); setTimeout(() => req.socket.destroy(), 50); return; }
        res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
        res.end(answer.raw ?? JSON.stringify((answer.status ?? 200) >= 500 ? { error: "MEMORY_EVIDENCE_UNAVAILABLE" } : SAVED));
      }, answer.waitMs ?? 0);
    });
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("missing fixture port");
  const env: NodeJS.ProcessEnv = { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}` };
  delete env.MURAGE_MEMORY_TOKEN;
  if (credential) env.MURAGE_MEMORY_TOKEN = "fixture-memory-capability";
  const child = await spawnBoundProxy("memory", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], { env, stdio: ["pipe", "pipe", "pipe"], dropUpstreams });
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
  const call = (name: string, args: Json) => new Promise<Json | "closed">(resolve => {
    const id = ++next;
    pending.set(id, resolve);
    child.once("close", () => resolve("closed"));
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });
  return { child, bodies, call };
}
const text = (reply: Json | "closed") => reply === "closed" ? "closed" : reply.result?.content?.[0]?.text;
const failed = (reply: Json | "closed") => reply === "closed" ? "closed" : reply.result?.isError === true;


const UNTIL = "2031-12-03";
const SITES: [site: string, tool: string, args: Json][] = [
  ["memory_save", "memory_save", { text: "the fixture review is on Friday", evidence: [{ quote: "the fixture review is on Friday" }], idempotencyKey: "memsupersede-proxy-1", until: UNTIL }],
  ["memory_propose_correction by id and version", "memory_propose_correction", { id: "fixture-memory", version: 1, replacement: "the fixture review is on Monday", evidence: [{ quote: "the fixture review is on Monday" }], idempotencyKey: "memsupersede-proxy-2", until: UNTIL }],
  ["memory_propose_correction by handle", "memory_propose_correction", { handle: "m1", replacement: "the fixture review is on Monday", evidence: [{ quote: "the fixture review is on Monday" }], idempotencyKey: "memsupersede-proxy-3", until: UNTIL }],
];
for (const [site, tool, args] of SITES) {
  it(`${site}: the bot's until reaches the harness route and the bot reads the answer, not a tool error`, async () => {
    const { bodies, call } = await rig([{}]);
    const reply = await call(tool, args);
    expect({ sent: bodies.map(body => body.until), failed: failed(reply) }, String(text(reply))).toEqual({ sent: [UNTIL], failed: false });
  });
}
it("tools/list: memory_save and memory_propose_correction show the bot an optional until", async () => {
  const { child } = await rig([{}]);
  const listed = await new Promise<Json>(resolve => {
    let buffered = "";
    child.stdout!.on("data", chunk => { buffered += chunk.toString(); const line = buffered.split("\n").find(entry => entry.includes('"id":"list"')); if (line) resolve(JSON.parse(line)); });
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: "list", method: "tools/list" }) + "\n");
  });
  const schema = (name: string) => (listed.result?.tools ?? []).find((entry: Json) => entry.name === name)?.inputSchema;
  expect({ save: schema("memory_save")?.properties?.until?.type, correction: schema("memory_propose_correction")?.properties?.until?.type,
    required: [...(schema("memory_save")?.required ?? []), ...(schema("memory_propose_correction")?.required ?? [])].includes("until") })
    .toEqual({ save: "string", correction: "string", required: false });
});
