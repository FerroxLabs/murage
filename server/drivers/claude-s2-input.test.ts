import { describe, expect, it } from "vitest";
import { ClaudeStdinGate, type StdinFrame } from "./cli-stdin.ts";
import { s2ProcessMiss, s2ProxyMiss } from "./claude-s2-process-witness.ts";
import { createPermissionBroker } from "./claude.ts";
import { connect } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitClaudeS2Barrier } from "./claude-s2-barrier.ts";

const user = (text: string): StdinFrame => ({ wire: JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n" });
const control = (id: string, subtype: string): StdinFrame => ({ wire: JSON.stringify({ type: "control_request", request_id: id, request: { subtype } }) + "\n" });
const success = { subtype: "success" };
const connected = { subtype: "success", response: { mcpServers: [{ name: "a", status: "connected" }, { name: "b", status: "connected" }] } };

describe("S2 input/barrier components (not driver integration evidence)", () => {
  it("T-S2-COLD-FIRST: cold first prompt is writable", () => {
    const gate = new ClaudeStdinGate();
    expect(gate.barrier).toBe("passed");
    expect(gate.route(user("prompt"))).toBe("write");
  });
  it("T-S2-STEER-MID-BARRIER: hold and passed-before-prompt window preserve order", async () => {
    const gate = new ClaudeStdinGate(); gate.open();
    const bytes: string[] = [];
    const sink = (frame: StdinFrame) => { bytes.push(frame.wire); };
    const send = (frame: StdinFrame) => { if (gate.route(frame) === "write") sink(frame); };
    let answer!: (value: typeof success) => void;
    let live: object | null = null; let started = 0;
    const barrier = awaitClaudeS2Barrier(gate, ["a"], async (_id, request) => request.subtype === "mcp_status"
      ? connected : new Promise(resolve => { answer = resolve; }), 1000, true, () => new Set(["a"]), async () => true);
    send(user("steer")); send(user("queued flush"));
    expect(bytes).toEqual([]); expect(live).toBeNull(); expect(started).toBe(0);
    answer(success);
    expect(await barrier).toBe(true);
    gate.release(user("prompt"), () => {
      live = {}; started++;
      expect(gate.barrier).toBe("passed");
      send(user("turn.started listener steer"));
    }, sink);
    expect(bytes).toEqual(["prompt", "steer", "queued flush", "turn.started listener steer"].map(text => user(text).wire));
    expect(started).toBe(1);
  });
  it("CL7a (N4): a refused prompt write hands every queued frame the prompt's error and writes 0 bytes after it", () => {
    const gate = new ClaudeStdinGate(); gate.open();
    const refused = new Error("memory-refused: ledger revoked");
    const done: Array<Error | null | undefined> = [];
    const queued = (text: string): StdinFrame => ({ ...user(text), done: error => { done.push(error); } });
    expect(gate.route(queued("steer one"))).toBe("held");
    expect(gate.route(queued("steer two"))).toBe("held");
    const bytes: string[] = [];
    expect(() => gate.release(user("prompt"), () => {}, frame => {
      if (frame.wire === user("prompt").wire) throw refused;
      bytes.push(frame.wire);
    })).toThrow(refused);
    expect(bytes).toEqual([]);
    expect(done).toEqual([refused, refused]);
    expect(gate.takeForCold()).toEqual([]);
  });
  it.each(["elicitation", "permission", "unknown"])("T-S2-ELICIT-MID-BARRIER: %s request fails without a response", async () => {
    const gate = new ClaudeStdinGate(); gate.open();
    const barrier = awaitClaudeS2Barrier(gate, ["a"], async () => new Promise(() => {}), 1000);
    expect(gate.route(user("steer"))).toBe("held");
    expect(gate.incomingRequest()).toBe(true);
    // Exercise the primitive policy independently of the incoming-request guard:
    // a typed-answer route cannot write even if an old callback survives.
    expect(gate.route({ wire: JSON.stringify({ type: "control_response", response: { answer: "secret" } }) })).toBe("blocked");
    expect(await barrier).toBe(false);
    expect(gate.takeForCold()).toEqual([user("steer")]);
    expect(gate.takeForCold()).toEqual([]);
  });
  it("T-S2-ALLOWLIST: only owned matching one-use request ids write", () => {
    const gate = new ClaudeStdinGate(); gate.open();
    gate.own("ours", "mcp_status");
    expect(gate.route(control("ours", "mcp_status"))).toBe("write");
    expect(gate.route(control("ours", "mcp_status"))).toBe("blocked");
    const other = new ClaudeStdinGate(); other.open();
    expect(other.route(control("foreign", "mcp_reconnect"))).toBe("blocked");
  });
  it("T-S2-BARRIER: all reconnect outcomes precede connected status", async () => {
    const gate = new ClaudeStdinGate(); gate.open();
    const calls: string[] = [];
    expect(await awaitClaudeS2Barrier(gate, ["a", "b"], async (id, request) => {
      expect(gate.route(control(id, request.subtype))).toBe("write");
      calls.push(request.serverName ?? request.subtype);
      return request.subtype === "mcp_status" ? connected : success;
    }, 1000, true, () => new Set(["a", "b"]), async () => true)).toBe(true);
    expect(calls).toEqual(["a", "b", "mcp_status"]);
    expect(gate.barrier).toBe("open"); // release owns the turn-start transition
  });
  // S04 R1: "connected" from the CLI is not enough; every mount must hold a relay connection authenticated with this generation's ticket.
  it.each([["one mount not re-authenticated", () => new Set(["a"])], ["no relay witness", undefined]] as const)("T-S2-R1: %s requires cold", async (_name, authed) => {
    const gate = new ClaudeStdinGate(); gate.open();
    expect(await awaitClaudeS2Barrier(gate, ["a", "b"], async (_id, request) => request.subtype === "mcp_status" ? connected : success,
      1000, true, authed, async () => true)).toBe(false);
    expect(gate.failure).not.toBeNull();
  });
  it.each([["genuine", 7, 7, false], ["swapped", 8, 7, true], ["no report (a stale one is not kept)", undefined, 7, true], ["no recorded child", 7, undefined, true],
  ] as const)("T-S2-B8e rule: %s", (_name, reported, child, miss) => { expect(s2ProxyMiss(reported, child)).toBe(miss); });
  // Broker rows over a real socket (not a driver row): the report counts only on a live connection of the current generation.
  it("T-S2-B8e broker: one report counts; a retired connection's report, a late one on it, and two reporters do not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b8e-"));
    const broker = await createPermissionBroker({ socketPaths: [join(dir, "b.sock")], onAsk: () => {}, onResolve: () => {} });
    const until = async (ok: () => boolean) => { const end = Date.now() + 5000; while (!ok()) { if (Date.now() > end) throw new Error("until timed out"); await new Promise(r => setTimeout(r, 10)); } };
    const hello = async (pid: unknown) => { const socket = connect(broker.socketPath); await new Promise(r => socket.once("connect", r)); socket.write(JSON.stringify({ t: "hello", pid }) + "\n"); return socket; };
    const sockets = [];
    try {
      expect(broker.proxyPid()).toBeUndefined();
      sockets.push(await hello(4242));
      await until(() => broker.proxyPid() === 4242);
      sockets[0]!.write(JSON.stringify({ t: "hello", pid: 4243 }) + "\n"); // only the first report of a connection is kept
      sockets.push(await hello("4242")); sockets.push(await hello(-1)); // not a pid: no report
      await new Promise(r => setTimeout(r, 150));
      expect(broker.proxyPid(), "first report only; malformed reports are none").toBe(4242);
      await broker.nextGeneration(); // retire: the sockets stay open until the helper stop
      expect(broker.proxyPid(), "stale: a retired connection's report proves nothing").toBeUndefined();
      sockets[0]!.write(JSON.stringify({ t: "hello", pid: 4242 }) + "\n");
      await new Promise(r => setTimeout(r, 150));
      expect(broker.proxyPid(), "stale: a late report on a retired connection is ignored").toBeUndefined();
    } finally { for (const socket of sockets) socket.destroy(); await broker.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it.each([["process witness says no", async () => false], ["no process witness", undefined]] as const)("T-S2-R2: %s requires cold", async (_name, witness) => {
    const gate = new ClaudeStdinGate(); gate.open();
    expect(await awaitClaudeS2Barrier(gate, ["a", "b"], async (_id, request) => request.subtype === "mcp_status" ? connected : success,
      1000, true, () => new Set(["a", "b"]), witness)).toBe(false);
    expect(gate.failure).not.toBeNull();
  });
  // r3.5 R2 rule table (the driver rows are claude-s2r-reuse W1, W9, W10, W11). CLI = 10; a = shim 21 under wrapper 20; b = shim 31 under 30.
  const tree = new Map([[20, 10], [21, 20], [30, 10], [31, 30], [40, 1], [41, 40]]);
  it.each([
    ["every shim reaches the CLI through its own wrapper", { a: 21, b: 31 }, [], tree, 3, null],
    ["a direct child", { a: 20, b: 30 }, [], tree, 0, null],
    ["no listing", { a: 21, b: 31 }, [], null, 3, "no-listing"],
    ["a mount with no reported pid", { a: 21 }, [], tree, 3, "no-pid"],
    ["a pid an earlier generation reported", { a: 21, b: 31 }, [31], tree, 3, "old-pid"],
    ["one pid for two mounts", { a: 21, b: 21 }, [], tree, 3, "shared-pid"],
    ["one wrapper for two mounts", { a: 21, b: 20 }, [], tree, 3, "shared-pid"],
    ["a shim that is gone", { a: 21, b: 99 }, [], tree, 3, "not-descendant"],
    ["a shim outside the CLI's tree", { a: 21, b: 41 }, [], tree, 3, "not-descendant"],
    ["a wrapper beyond the cap", { a: 21, b: 31 }, [], tree, 0, "not-descendant"],
    ["an earlier generation's shim alive", { a: 21, b: 31 }, [41], tree, 3, "prior-alive"],
    ["a wrapper an earlier generation used", { a: 21, b: 31 }, [30], tree, 3, "old-pid"],
  ] as const)("T-S2-R2 rule: %s", (_name, shims, prior, parents, cap, miss) => {
    expect(s2ProcessMiss(10, ["a", "b"], { shims: new Map(Object.entries(shims)), prior: new Set(prior), priorKnown: true }, parents, cap)).toBe(miss);
  });
  it("T-S2-R2 rule: an earlier generation whose processes could not be listed proves nothing", () => {
    expect(s2ProcessMiss(10, ["a", "b"], { shims: new Map([["a", 21], ["b", 31]]), prior: new Set(), priorKnown: false }, tree, 3)).toBe("prior-unknown");
  });
  it.each(["error", "null", "timeout", "unsupported", "disconnected", "throw"])("T-S2-BARRIER: %s requires cold", async kind => {
    const gate = new ClaudeStdinGate(); gate.open();
    const result = await awaitClaudeS2Barrier(gate, ["a", "b"], async (_id, request) => {
      if (kind === "throw") throw new Error("transport failed");
      if (kind === "timeout") return new Promise(() => {});
      if (request.subtype === "mcp_reconnect") return kind === "error" ? { subtype: "error" } : kind === "null" ? null : success;
      return kind === "unsupported" ? { subtype: "error" } : { subtype: "success", response: { mcpServers: [{ name: "a", status: "connected" }, { name: "b", status: "failed" }] } };
    }, 10);
    expect(result).toBe(false);
    expect(gate.failure).not.toBeNull();
    expect(gate.barrier).toBe("open");
  });
  it("T-S2-UNSUPPORTED: known unsupported build does not reconnect", async () => {
    const gate = new ClaudeStdinGate(); gate.open();
    let called = false;
    expect(await awaitClaudeS2Barrier(gate, ["a"], async () => { called = true; return success; }, 100, false)).toBe(false);
    expect(called).toBe(false);
  });
});
