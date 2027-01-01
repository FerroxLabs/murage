// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H22 class (carried-17 4AB, Sean 11-16), LF03 rebuild (owner q1026-h22b): a proxy that drops MCP notifications/cancelled
// keeps a withdrawn tool call's upstream request open and still answers it later. The agents proxy rows live in
// agents-proxy-cancel-1026.test.ts (29c2ac3410). Here: dweb-proxy.ts api (dweb_opencode_run, a 300 s daemon run), and one row where
// the cancel lands while the answer's body is already arriving: that body is read whole and the proxy is not sealed
// (mcp-withdrawal.ts untilAnswered).
// The real proxy entry runs behind the real release door (testing/bound-proxy-fixture.ts runBoundBridge, owner turn) against a
// loopback far end that holds the first call open. A second call asks the far end whether the first request was closed.
// RED on bde6c169a6 (dev/1026-next): the cancel is ignored, the first request is still open when the second call arrives.
// LEDGER-1026 H22b (MAIN-RULING :19822 (10), owner q1026-h22b): unified-browser-proxy.ts rows, default (builtin) and "Use my Chrome"
// (extension) transports. RED on bde6c169a6: that proxy runs one line at a time and never reads the cancel while a call runs, so the
// next call waits behind the withdrawn one and is never answered (the fixture times out: the ids row fails).
// LEDGER-1026 H80 (MAIN-RULING :19989, owner q1026-h22b): permission-proxy.ts, an ask waiting on the owner's card. The real proxy is
// spawned behind the real release door against the real broker (createPermissionBroker) and, for a late answer, a fixture broker.
// RED on bde6c169a6: the proxy drops every notification, so the card stays open and the owner can still allow the withdrawn call.
// A reply to a withdrawn id never reaches the engine either way: the release door consumes it (consuming-turn-ingress.ts:81).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runBoundBridge, spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { createPermissionBroker } from "./claude.ts";
import { brokerSocketPath } from "../procs.ts";

type Reply = { id?: unknown; result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> }; error?: { message?: string } };
const init = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "initialize", params: {} });
const call = (id: number, name: string, args: Record<string, string>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const cancel = (requestId: number) => JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "fixture withdraw" } });

const SITES = [
  { site: "dweb-proxy.ts dweb_opencode_run", role: "dweb", midBody: false, script: "await import('./server/drivers/dweb-proxy.ts');", route: "/api/opencode/run",
    tool: "dweb_opencode_run", held: { command: "held" }, next: { command: "next" }, answer: (text: string) => ({ status: "ok", output: text }),
    env: (url: string) => ({ DWEB_URL: url }) },
  { site: "dweb-proxy.ts dweb_opencode_run cancelled mid-body", role: "dweb", midBody: true, script: "await import('./server/drivers/dweb-proxy.ts');", route: "/api/opencode/run",
    tool: "dweb_opencode_run", held: { command: "held" }, next: { command: "next" }, answer: (text: string) => ({ status: "ok", output: text }),
    env: (url: string) => ({ DWEB_URL: url }) },
  ...([["builtin", false], ["builtin", true], ["extension", false]] as const).map(([transport, midBody]) => ({
    // Short names: vitest cuts a $site past 40 characters, which made two rows share one name.
    site: `unified-browser ${transport}${midBody ? " mid-body" : ""}`, role: "unifiedBrowser", midBody,
    script: "const m=await import('./server/drivers/unified-browser-proxy.ts');void m.runUnifiedBrowserProxy();", route: "/api/internal/unified-browser",
    tool: "agent_browser_wait", held: { selector: "held" }, next: { selector: "next" }, answer: (text: string) => ({ content: [{ type: "text", text }] }),
    env: (url: string) => ({ MURAGE_CONTROL_URL: url, MURAGE_CONTROL_TOKEN: "fixture-token", MURAGE_BROWSER_TRANSPORT: transport }),
    // The browser's own call deadline is 60 s or more (unified-browser-proxy.ts callTimeout): the fixture gives up well before it.
    bridgeMs: 20_000 })),
] as const;

/** A loopback far end: the first call is held open and never answered; the second answers whether the first was closed. */
async function farEnd(route: string, answer: (text: string) => object, midBody: boolean): Promise<{ url: string; held: { open: boolean; seen: boolean; queuedSeen: boolean }; close(): void }> {
  const held = { open: false, seen: false, queuedSeen: false };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: { folder?: string; command?: string; query?: string; method?: string; params?: { arguments?: { selector?: string } } } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* not JSON */ }
      const path = req.url?.split("?")[0];
      if (body.params?.arguments?.selector === "queued") held.queuedSeen = true;
      // The browser proxy's sticky read (unified-browser-proxy.ts carriesOn): this request does not carry on in the owner's browser.
      if (path === route && body.method === "murage/floor-read") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"climb":false}'); return; }
      if (path === route && (body.folder ?? body.command ?? body.query ?? body.params?.arguments?.selector) === "held") {
        held.seen = true; held.open = true;
        res.on("close", () => { held.open = false; });
        // Mid-body: the answer starts now and ends after the cancel has landed.
        if (midBody) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"ok":true,"text":"held'); setTimeout(() => res.end('"}'), 3_000); }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (path === route) res.end(JSON.stringify(answer(`held-open=${held.open} held-seen=${held.seen} queued-seen=${held.queuedSeen}`)));
      else res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, held, close: () => { server.closeAllConnections(); server.close(); } };
}

describe("H22: MCP notifications/cancelled stops the proxy's running tool call", () => {
  it.each(SITES)("$site: a withdrawn call ends its upstream request and gets no reply; the next call is answered", async (row) => {
    const far = await farEnd(row.route, row.answer, row.midBody);
    try {
      const env = { ...row.env(far.url), MURAGE_BOT_ID: "B", MURAGE_THREAD_ID: "T" };
      let fixtureError = "";
      const bridge = runBoundBridge(row.script, [init(0), call(1, row.tool, row.held), cancel(1), call(2, row.tool, row.next)], 2, false,
        { role: row.role, env, owner: true, delays: [0, 500, 1_000, 1_000], timeoutMs: "bridgeMs" in row ? row.bridgeMs : 60_000 })
        // A sealed proxy (a withdrawal taken for a lost connection) is a refusal the fixture throws: asserted on its own below.
        .catch((error: unknown) => { fixtureError = String(error); return [] as string[]; });
      // ASTRA :20223: the cancel itself is checked at the far end, not through the bridge's own deadline: the withdrawn request is
      // closed within a few seconds of the cancel (the browser's call deadline is 60 s or more; dweb has none this short).
      await until(() => far.held.seen, 30_000);
      await until(() => !far.held.open, 8_000);
      const closed = { seen: far.held.seen, open: far.held.open };
      const frames = await bridge;
      if (!row.midBody) expect(closed, "the engine's cancel closed the withdrawn call's upstream request").toEqual({ seen: true, open: false });
      expect(fixtureError, "the withdrawal never seals the proxy (no refusal at the release door)").not.toContain("unexpected fixture refusal");
      const replies = frames.map((frame) => { try { return JSON.parse(frame) as Reply; } catch { return { id: frame } as Reply; } });
      expect(replies.map((reply) => reply.id), "the withdrawn call gets no reply; the others are answered").toEqual([0, 2]);
      const next = replies.find((reply) => reply.id === 2)?.result?.content?.[0]?.text ?? "";
      expect(next, "the second call reached the far end after the first was held there").toContain("held-seen=true");
      // A body already arriving is read whole (no seal, checked above); any other withdrawn request is closed at once.
      if (!row.midBody) expect(next, "the withdrawn call's upstream request was closed before the next call arrived").toContain("held-open=false");
    } finally { far.close(); }
  }, 90_000);

  // H22b (Opus self-review): this proxy reads ahead of the running call, so a cancel can name a call still waiting its turn. That call
  // never runs: no step reaches the browser after the engine withdrew it.
  // ASTRA :20016: a cancel whose method is JSON-escaped ("notifications\/cancelled") is the same notification once parsed. Only the
  // queued call's cancel is escaped: one the proxy misses lets that call reach the browser (queued-seen), never a stuck proxy.
  it.each([["builtin", false], ["extension", false], ["builtin", true]] as const)("unified-browser %s (escaped %s): a call withdrawn while still queued never runs", async (transport, escaped) => {
    const cancelLine = (requestId: number) => escaped ? cancel(requestId).replace("notifications/cancelled", "notifications\\/cancelled") : cancel(requestId);
    const far = await farEnd("/api/internal/unified-browser", (text: string) => ({ content: [{ type: "text", text }] }), false);
    try {
      const env = { MURAGE_CONTROL_URL: far.url, MURAGE_CONTROL_TOKEN: "fixture-token", MURAGE_BROWSER_TRANSPORT: transport, MURAGE_BOT_ID: "B", MURAGE_THREAD_ID: "T" };
      const bridge = runBoundBridge("const m=await import('./server/drivers/unified-browser-proxy.ts');void m.runUnifiedBrowserProxy();",
        [init(0), call(1, "agent_browser_wait", { selector: "held" }), call(2, "agent_browser_wait", { selector: "queued" }), cancelLine(2), cancel(1),
          call(3, "agent_browser_wait", { selector: "next" })], 2, false,
        { role: "unifiedBrowser", env, owner: true, delays: [0, 500, 300, 300, 300, 1_000], timeoutMs: 20_000 })
        .catch((error: unknown) => [`fixture: ${String(error)}`]);
      // ASTRA :20223: the running call's cancel is checked at the far end, never through the bridge's own deadline.
      await until(() => far.held.seen, 30_000);
      await until(() => !far.held.open, 8_000);
      const heldClosed = { seen: far.held.seen, open: far.held.open };
      const frames = await bridge;
      expect(heldClosed, "the cancel closed the running call ahead of the queued one").toEqual({ seen: true, open: false });
      const replies = frames.map((frame) => { try { return JSON.parse(frame) as Reply; } catch { return { id: frame } as Reply; } });
      expect(replies.map((reply) => reply.id), "both withdrawn calls get no reply; the next call is answered").toEqual([0, 3]);
      expect(replies.find((reply) => reply.id === 3)?.result?.content?.[0]?.text ?? "", "the queued call never reached the browser").toContain("queued-seen=false");
    } finally { far.close(); }
  }, 60_000);
});

const PERMISSION_PROXY = fileURLToPath(new URL("../permission-proxy.ts", import.meta.url));
const approve = (id: number, name: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "approve", arguments: { tool_name: "Write", input: { file_path: `/fixture/${name}.txt` } } } });
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (ready: () => boolean, ms = 5_000) => { for (const end = Date.now() + ms; !ready() && Date.now() < end;) await settle(20); };
/** The real permission proxy behind the real release door, connected to `socketPath`; its stdout frames as they arrive. */
async function permissionProxy(socketPath: string) {
  const child = await spawnBoundProxy("permission", process.execPath, [PERMISSION_PROXY, socketPath], { windowsHide: true, env: process.env });
  const frames: Reply[] = [];
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) { frames.push(JSON.parse(buf.slice(0, nl)) as Reply); buf = buf.slice(nl + 1); }
  });
  // What the proxy itself wrote, before the release door (the door consumes a late reply to a cancelled id: consuming-turn-ingress.ts).
  const written: unknown[] = [];
  let raw = "";
  (child.stdio[1] as NodeJS.ReadableStream).on("data", (chunk: string | Buffer) => {
    raw += String(chunk);
    for (let nl = raw.indexOf("\n"); nl !== -1; nl = raw.indexOf("\n")) {
      const frame = (JSON.parse(raw.slice(0, nl)) as { frame?: unknown }).frame; raw = raw.slice(nl + 1);
      written.push((typeof frame === "string" ? JSON.parse(frame) : frame as { id?: unknown })?.id);
    }
  });
  const decided = () => frames.map((frame) => [frame.id, (() => { try { return JSON.parse(frame.result?.content?.[0]?.text ?? "").behavior; } catch { return frame.error?.message; } })()]);
  // A proxy whose broker connection was taken for gone may outlive its stdin: it is stopped after a grace, so the row fails at its
  // assertion and never at the test deadline.
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.stdin.end();
    if (!await Promise.race([exited.then(() => true), settle(3_000).then(() => false)])) { child.kill(); await exited; }
  };
  return { child, frames, written, decided, stop };
}

describe("H80: MCP notifications/cancelled withdraws an ask waiting on the owner's card", () => {
  it("permission-proxy.ts + the real broker: the card closes unanswered, no approval, a cancel naming another id touches nothing, the next ask opens a fresh card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-h80-"));
    const asks: Array<{ id: string; input?: unknown }> = [];
    const resolved: Array<{ id: string; behavior: string; source: string }> = [];
    const broker = await createPermissionBroker({ socketPaths: [brokerSocketPath(dir, basename(dir))], onAsk: (ask) => asks.push(ask),
      onResolve: (done) => resolved.push({ id: done.id, behavior: done.behavior, source: done.source }) });
    const proxy = await permissionProxy(broker.socketPath);
    try {
      proxy.child.stdin.write(approve(1, "held") + "\n");
      await until(() => asks.length === 1);
      expect(asks.length, "the held ask opened its card").toBe(1);
      const held = asks[0]!.id;
      proxy.child.stdin.write(cancel(7) + "\n");
      await settle(500);
      expect([broker.isPending(held), resolved.length], "a cancel naming another id leaves the card open").toEqual([true, 0]);
      proxy.child.stdin.write(cancel(1) + "\n");
      await until(() => resolved.length > 0, 3_000);
      expect(resolved, "the withdrawn ask's card closed, not answered by anyone").toEqual([{ id: held, behavior: "deny", source: "unavailable" }]);
      expect([broker.isPending(held), broker.answer(held, "allow", "late owner allow")], "no approval can be recorded on the withdrawn card").toEqual([false, false]);
      proxy.child.stdin.write(approve(2, "next") + "\n");
      await until(() => asks.length === 2);
      expect(asks.map((ask) => ask.id !== held && ask.input), "the next ask opens a fresh card").toEqual([false, { file_path: "/fixture/next.txt" }]);
      broker.answer(asks[1]!.id, "allow", "Owner decision");
      await until(() => proxy.frames.length > 0);
      await settle(300);
      expect([proxy.written, proxy.decided()], "the proxy writes no reply for the withdrawn call; the next call gets the owner's allow").toEqual([[2], [[2, "allow"]]]);
    } finally { await proxy.stop(); broker.close(); removeTempDirSync(dir); }
  }, 30_000);

  it("permission-proxy.ts + a broker whose answer was already on the way: the late answer is ignored, the broker is told, the next call is answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-h80-"));
    const socketPath = brokerSocketPath(dir, basename(dir));
    const lines: Array<{ t?: string; id?: string; input?: unknown }> = [];
    let socket: Socket | undefined;
    const fixture = createNetServer((conn) => {
      socket = conn; let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => { buf += chunk; for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); } });
    });
    await once(fixture.listen(socketPath), "listening");
    const proxy = await permissionProxy(socketPath);
    try {
      proxy.child.stdin.write(approve(1, "held") + "\n");
      await until(() => lines.some((line) => line.t === "ask"));
      const held = lines.find((line) => line.t === "ask")!.id!;
      proxy.child.stdin.write(cancel(1) + "\n");
      await until(() => lines.some((line) => line.t === "withdraw"), 1_500);
      socket!.write(JSON.stringify({ t: "answer", id: held, behavior: "allow" }) + "\n");
      await settle(300);
      proxy.child.stdin.write(approve(2, "next") + "\n");
      await until(() => lines.filter((line) => line.t === "ask").length === 2, 3_000);
      const next = lines.filter((line) => line.t === "ask")[1]?.id;
      if (next) socket!.write(JSON.stringify({ t: "answer", id: next, behavior: "allow" }) + "\n");
      await until(() => proxy.frames.length > 0, 3_000);
      await settle(300);
      expect([proxy.written, proxy.decided()], "no reply for the withdrawn call after the broker answered it; the connection survived and answered the next").toEqual([[2], [[2, "allow"]]]);
      expect(lines.filter((line) => line.t === "withdraw"), "the broker was told which ask was withdrawn").toEqual([{ t: "withdraw", id: held }]);
    } finally { await proxy.stop(); fixture.close(); removeTempDirSync(dir); }
  }, 30_000);
});
