// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING :25194 (1) (owner q1026-realengine): asked about "yesterday" by an owner far from UTC, the bot must search the owner's
// yesterday. Murage resolves every since/until on the owner's calendar (time-window.ts:82, SP10), but the window help the engine was
// shown said "plain words resolved by Murage in UTC". Real spawned memory proxy, real HTTP stub for the harness:
//  W1-HELP  tools/list: each since/until of thread_search and memory_search tells the engine the owner's calendar, never UTC.
//  W3-CORE  with the memory core on (MURAGE_MEMCORE=1) its search takes no window (memcore/door.ts strict schema): memory_search is
//           listed without since/until, and thread_search (not a core path) keeps them.
// The resolver itself and a bare-date `before` on the owner's calendar are witnessed through the harness handler in thread-recall.test.ts
// (SP10 rows and the :25194 (1) `before` rows).
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";

type Json = Record<string, any>;
const open: { stub: Server; child: ChildProcess }[] = [];
afterEach(async () => {
  for (const { stub, child } of open.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    stub.closeAllConnections();
    await new Promise<void>(resolve => stub.close(() => resolve()));
  }
});

async function rig(env: Record<string, string> = {}) {
  const stub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hits: [], more: false }));
    });
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("missing fixture port");
  const child = await spawnBoundProxy("memory", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./memory-proxy.ts", import.meta.url))], {
    env: { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${address.port}`, MURAGE_MEMORY_TOKEN: "fixture-memory-capability", ...env },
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
  return { rpc };
}

// One row per site of the window help (SITES.md): every tool argument the engine reads it on.
const SITES = [["thread_search", "since"], ["thread_search", "until"], ["memory_search", "since"], ["memory_search", "until"]] as const;

it.each(SITES)("W1-HELP %s %s tells the engine the owner's calendar, never UTC", async (tool, end) => {
  const { rpc } = await rig();
  const listed = await rpc("tools/list", {});
  const help = String((listed.result?.tools ?? []).find((entry: Json) => entry.name === tool)?.inputSchema?.properties?.[end]?.description);
  expect(help, `W1-HELP ${tool}.${end} names the owner's calendar`).toMatch(/plain words resolved by Murage on the owner's calendar \(their own time zone, not UTC\)/);
  expect(help, `W1-HELP ${tool}.${end} never says words resolve in UTC`).not.toMatch(/resolved by Murage in UTC/);
}, 30_000);

it("W3-CORE with the memory core on, memory_search offers no window the core would refuse; thread_search keeps its window", async () => {
  const { rpc } = await rig({ MURAGE_MEMCORE: "1" });
  const listed = await rpc("tools/list", {});
  const props = (name: string) => Object.keys((listed.result?.tools ?? []).find((entry: Json) => entry.name === name)?.inputSchema?.properties ?? {});
  expect(props("memory_search").filter(key => key === "since" || key === "until"), "W3-CORE memory_search has no since/until on the core").toEqual([]);
  expect(props("memory_search"), "W3-CORE memory_search is still listed with its query").toContain("query");
  expect(props("thread_search").filter(key => key === "since" || key === "until"), "W3-CORE thread_search keeps its window").toEqual(["since", "until"]);
}, 30_000);
