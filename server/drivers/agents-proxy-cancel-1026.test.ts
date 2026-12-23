// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H22 (carried-17 4AB, Sean 11-16): MCP notifications/cancelled was dropped, so a cancelled tools/call kept its harness request
// open and still answered. On the real proxy process, one row per harness-request site a tool call reaches (api, apiLong, the
// direct proxyFetch of needs_owner_now), before the answer starts and in the middle of its body: the cancel ends that request,
// the cancelled id gets no answer, and the mount stays up.
// H119 (BLOCKEDSWEEP :24417, MAIN-RULING :24465): the save of an oversized result (capResult, POST /api/internal/tool-result) ran
// after the call's own work with only its 3 s cap, so a cancel during a slow save left the POST open until that cap. One row per
// capResult caller (the result and the error message). RED on fix/1026-train1 b619e2cbd5: the save is still open 1.5 s after the cancel.
import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROXY = join(dirname(fileURLToPath(import.meta.url)), "agents-proxy.ts");
const open: Array<{ child: ChildProcess; stub: Server }> = [];
afterEach(async () => {
  for (const { child, stub } of open.splice(0)) { child.kill(); stub.closeAllConnections(); await new Promise<void>(r => stub.close(() => r())); }
});

async function start(holdPath: string, midBody = false, agents?: { status: number; body: string }) {
  const state = { held: [] as string[], closed: [] as string[], hold: true };
  let heldNow: () => void = () => {};
  let closedNow: () => void = () => {};
  const stub = createServer((req, res) => {
    const url = req.url ?? "";
    req.resume();
    req.on("end", () => {
      if (url.startsWith("/api/internal/tool-switches")) { res.writeHead(200, { "content-type": "application/json" }); res.end('{"toolsOff":[]}'); return; }
      if (agents && url.startsWith("/api/internal/agents")) { res.writeHead(agents.status, { "content-type": "application/json" }); res.end(agents.body); return; }
      if (state.hold && url.startsWith(holdPath)) {
        res.on("close", () => { if (!res.writableEnded) { state.closed.push(url); closedNow(); } });
        // mid-body: the answer has started (headers and its first bytes are out) and the rest never comes
        if (midBody) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"bots":[{"id":"b2",'); setTimeout(() => { state.held.push(url); heldNow(); }, 500); return; }
        state.held.push(url); heldNow();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }); res.end('{"bots":[{"id":"b2","name":"Fixture peer"}],"text":"ran"}');
    });
  });
  await new Promise<void>(r => stub.listen(0, "127.0.0.1", () => r()));
  const port = (stub.address() as { port: number }).port;
  const child = await spawnBoundProxy("agents", process.execPath, [PROXY], { env: { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${port}`, MURAGE_BOT_ID: "scout", MURAGE_THREAD_ID: "t1",
    MURAGE_COMMS_TOKEN: "tok-h22", MURAGE_TURN_DEPTH: "0", MURAGE_NEEDS_OWNER_NOW: "1" }, stdio: ["pipe", "pipe", "inherit"] });
  open.push({ child, stub });
  const pending = new Map<number, (m: any) => void>();
  const answered = new Set<number>();
  let buf = ""; let n = 0;
  child.stdout!.on("data", c => {
    buf += c; let nl;
    while ((nl = buf.indexOf("\n")) !== -1) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (!line.trim()) continue; const msg = JSON.parse(line); answered.add(msg.id); pending.get(msg.id)?.(msg); pending.delete(msg.id); }
  });
  const write = (msg: unknown) => child.stdin!.write(JSON.stringify(msg) + "\n");
  const rpc = (method: string, params?: unknown) => { const id = ++n; return { id, reply: new Promise<any>(resolve => { pending.set(id, resolve); write({ jsonrpc: "2.0", id, method, params }); }) }; };
  await rpc("initialize", { protocolVersion: "2024-11-05" }).reply;
  const within = (ms: number, until: (wake: () => void) => boolean) => new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    const check = () => { if (until(check)) { clearTimeout(timer); resolve(true); } };
    check();
  });
  const held = (ms: number) => within(ms, wake => { heldNow = wake; return state.held.length > 0; });
  const closed = (ms: number) => within(ms, wake => { closedNow = wake; return state.closed.length > 0; });
  return { rpc, write, answered, state, held, closed };
}

const SITES = [
  { site: "api (list_bots)", path: "/api/internal/agents", name: "list_bots", args: {}, midBody: false },
  { site: "apiLong (publish_site)", path: "/api/internal/publish-site", name: "publish_site", args: { folder: "site", site_name: "Fixture site" }, midBody: false },
  { site: "proxyFetch (needs_owner_now)", path: "/api/internal/needs-owner-now", name: "needs_owner_now", args: { line: "fixture line" }, midBody: false },
  { site: "api mid-body (list_bots)", path: "/api/internal/agents", name: "list_bots", args: {}, midBody: true },
  { site: "apiLong mid-body (publish_site)", path: "/api/internal/publish-site", name: "publish_site", args: { folder: "site", site_name: "Fixture site" }, midBody: true },
] as const;

describe("H22 notifications/cancelled stops the running tool call", () => {
  it.each(SITES)("$site: the cancel ends the harness request, the cancelled id gets no answer, the mount stays up", async ({ path, name, args, midBody }) => {
    const p = await start(path, midBody);
    const call = p.rpc("tools/call", { name, arguments: args });
    expect(await p.held(10_000)).toBe(true);
    p.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id, reason: "fixture cancel" } });
    expect(await p.closed(5_000)).toBe(true);
    // a later call on the same mount is answered, and by then the cancelled one has still had no answer
    p.state.hold = false;
    const next = await Promise.race([p.rpc("tools/call", { name: "list_bots", arguments: {} }).reply, new Promise<null>(r => setTimeout(() => r(null), 10_000))]);
    expect(next?.result?.isError ?? "no answer: the mount was sealed").toBe(false);
    await new Promise(r => setTimeout(r, 3_000));
    expect(p.answered.has(call.id)).toBe(false);
  }, 30_000);
});

// Each answer is well past AGENT_RESULT_CAP_CHARS (24 000), so the proxy saves the overflow before it answers the engine.
const roster = JSON.stringify({ bots: Array.from({ length: 400 }, (_, i) => ({ id: `b${i}`, name: `Fixture peer ${i}`, description: "d".repeat(120) })) });
const SPILLS = [
  { site: "capResult of the result (list_bots roster)", agents: { status: 200, body: roster } },
  { site: "capResult of the error (list_bots refusal)", agents: { status: 403, body: JSON.stringify({ error: "r".repeat(30_000) }) } },
] as const;

describe("H119 a cancel during the save of an oversized result ends that save", () => {
  it.each(SPILLS)("$site: the cancel ends the held POST /api/internal/tool-result well inside its 3 s cap; the mount stays up", async ({ agents }) => {
    const p = await start("/api/internal/tool-result", false, agents);
    const call = p.rpc("tools/call", { name: "list_bots", arguments: {} });
    expect(await p.held(10_000)).toBe(true);
    p.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id, reason: "fixture cancel" } });
    expect(await p.closed(1_500), "the cancel ended the held save, not its 3 s cap").toBe(true);
    p.state.hold = false;
    const next = await Promise.race([p.rpc("tools/call", { name: "list_bots", arguments: {} }).reply, new Promise<null>(r => setTimeout(() => r(null), 10_000))]);
    expect(next?.result ?? "no answer: the mount was sealed").toBeTypeOf("object");
    await new Promise(r => setTimeout(r, 3_000));
    expect(p.answered.has(call.id)).toBe(false);
  }, 30_000);
});
