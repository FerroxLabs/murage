import * as processTree from "./process-tree.ts";
import * as s2ProcessWitness from "./claude-s2-process-witness.ts";
import { DatabaseSync } from "node:sqlite";
import { steerBuilt } from "./engine-input.ts";
import { fencedTurnInput } from "./engine-input.ts";
import { buildPrompt, promptPart, noneRef } from "../memory/prompt-parts.ts";
import { checkedOpenTurns } from "../memory/lineage-write.ts";
import { afterEach, expect, it, vi, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ensureDirs } from "../config.ts";
import { ClaudeDriver, observeClaudeWarmKeyForTests, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { recordEvents } from "../testing/events.ts";
import { hasClaudeS2Pending, claudeS2HasLiveTurn, claudeS2SteerAdapter } from "./claude-s2-pending.ts";
import type { SendTurnInput } from "../contracts.ts";
import { decorateOwnerTurnInstance, setOwnerTurnResolver } from "../harness/power-owner-adapter.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
// S04: mounted reuse is the warm.s2r flag (MAIN flips it); these suites exercise the reuse path, so it is ON here.
setWarmS2rSource(() => ({ warmS2r: true }));
import { CliMountRelay, relayHeld } from "./cli-mount-relay.ts";
import { warmPool } from "./warm-pool.ts";
// S04 R1 (relay ticket witness) is proven on the real relay path (claude-s2r-reuse.test.ts W2). This suite's CLI fixture answers
// reconnects without real relay shims, so the witness reads every mount authenticated, as the allowlist receipt was stubbed before.
beforeEach(() => { vi.spyOn(CliMountRelay.prototype, "authenticatedMounts").mockImplementation(function (this: CliMountRelay) { return new Set(Object.keys(this.servers)); }); });
// r3.5 R2: these peers do not start the real mount shims, so no shim pid is ever reported; the process witness has its own rows (claude-s2r-reuse W9-W11).
beforeEach(() => { vi.spyOn(s2ProcessWitness, "claudeS2ProcessWitness").mockResolvedValue(true); });

// The executable is an isolated wire-protocol fixture, so qualification is
// an explicit injected receipt at this I/O edge, never an ambient test unlock.
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const receipt = { platform: "linux" as const, arch: "fixture", version: "0.0.0",
    build: "0".repeat(64), evidence: "isolated-wire-fixture" };
  const qualified = () => actual.claudeS2Qualified({}, receipt.platform,
    receipt.version, receipt.build, receipt.arch, [receipt]);
  // Inject the isolated protocol receipt at both identity I/O edges.
  return { ...actual, claudeS2QualifiedCli: async () => qualified(), claudeS2QualifiedCliNow: qualified };
});
vi.mock("./process-tree.ts", async original => ({ ...await original<typeof import("./process-tree.ts")>(),
  descendantBaseline: async () => new Set<number>(), untrackedDescendants: async () => new Set<number>(),
}));
const stdinProbe = vi.hoisted(() => ({ write: undefined as undefined | ((wire: string) => void) }));
// q1024-steerquar H1: a kept CLI whose stop can never be confirmed (it is not signalled and never reads stopped).
// MAIN-RULING :30794: with `connectors` set, every connector (an integration's mount child) spawned from then on is held on its own
// pid, independently of the engine: never signalled, never confirmed. `launched` sees each engine launch (its command).
const heldProbe = vi.hoisted(() => ({ pid: null as number | null, connectors: null as Set<number> | null,
  engineProofAfterFirstAttempt: false,
  launched: undefined as undefined | ((command: string) => void),
  /** Every engine child by pid (not a mount child), so a row can hold one's "close" (holdKeptClose below). */
  children: new Map<number, import("node:child_process").ChildProcess>() }));
vi.mock("../procs.ts", async original => {
  const api = await original<typeof import("../procs.ts")>();
  const held = (child: { pid?: number }) => child.pid !== undefined && (child.pid === heldProbe.pid || !!heldProbe.connectors?.has(child.pid));
  const firstProbe = new WeakSet<object>();
  return { ...api,
    killCliTree: (...args: Parameters<typeof api.killCliTree>) => { if (!held(args[0])) api.killCliTree(...args); },
    awaitCliTreeStopped: (...args: Parameters<typeof api.awaitCliTreeStopped>) => {
      const [child] = args;
      if (!held(child)) return api.awaitCliTreeStopped(...args);
      if (heldProbe.engineProofAfterFirstAttempt && child.pid === heldProbe.pid && firstProbe.has(child)) return api.awaitCliTreeStopped(...args);
      firstProbe.add(child);
      return Promise.resolve(false);
    },
    cliTreeStoppedSignal: (...args: Parameters<typeof api.cliTreeStoppedSignal>) => held(args[0])
      ? new Promise<void>(resolve => { const t = setInterval(() => { if (!held(args[0])) { clearInterval(t); resolve(); } }, 50); }).then(() => api.cliTreeStoppedSignal(...args))
      : api.cliTreeStoppedSignal(...args),
    cliTreeConfirmedStopped: (...args: Parameters<typeof api.cliTreeConfirmedStopped>) => held(args[0]) ? false : api.cliTreeConfirmedStopped(...args),
    spawnCli: (...args: Parameters<typeof api.spawnCli>) => {
    if (args[1]?.[0] !== "-e") heldProbe.launched?.(args[0]);
    const child = api.spawnCli(...args);
    if (args[1]?.[0] !== "-e" && child.pid !== undefined) heldProbe.children.set(child.pid, child);
    if (heldProbe.connectors && args[1]?.[0] === "-e" && child.pid !== undefined) heldProbe.connectors.add(child.pid);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: any, ...rest: any[]) => {
      stdinProbe.write?.(String(chunk));
      return (write as any)(chunk, ...rest);
    }) as typeof child.stdin.write;
    return child;
  } };
});
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  stdinProbe.write = undefined;
  if (heldProbe.pid !== null) { try { process.kill(heldProbe.pid, "SIGKILL"); } catch {} heldProbe.pid = null; }
  for (const pid of heldProbe.connectors ?? []) { try { process.kill(pid, "SIGKILL"); } catch {} }
  heldProbe.connectors = null; heldProbe.launched = undefined; heldProbe.children.clear();
  heldProbe.engineProofAfterFirstAttempt = false;
  vi.unstubAllEnvs(); resetClaudeMcpReadinessForTests(); resetClaudeVersionGate();
});
async function until(check: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!check()) { if (Date.now() > deadline) throw new Error("S2 production fixture deadline"); await new Promise(r => setTimeout(r, 10)); }
}
async function fixture(fail: boolean, incoming?: string, unsupported = false, providerRoute?: SendTurnInput["providerRoute"]) {
  ensureDirs(); // server/testing/setup.ts owns the isolated test data HOME
  const root = mkdtempSync(join(tmpdir(), "s2-production-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, "claude.mjs");
  const runtime = readFileSync(new URL("claude-s2-runtime-cli.fixture.mjs", import.meta.url), "utf8");
  // The copied executable still loads the real process-visibility helper;
  // its repository-relative import cannot resolve from a temporary directory.
  writeFileSync(cli, runtime.replace('import "../../shared/win-hide-child-process.mjs";',
    `import ${JSON.stringify(new URL("../../shared/win-hide-child-process.mjs", import.meta.url).href)};`));
  chmodSync(cli, 0o755);
  const log = join(root, "stdin.jsonl"), release = join(root, "release");
  const failChild = join(root, "fail-one-mount");
  // MAIN-RULING :30794: while holdConnector exists, a connector outlives the end of its stdin (a real integration still running).
  const holdConnector = join(root, "hold-connector");
  const mountCode = `const fs=require('node:fs'); const flag=${JSON.stringify(failChild)}; if(fs.existsSync(flag)){fs.unlinkSync(flag);process.exit(1);} process.stdin.on('end',()=>{ if(fs.existsSync(${JSON.stringify(holdConnector)})) setInterval(()=>{},1000); }); process.stdin.resume();`;
  vi.stubEnv("FAKE_CLAUDE_S2_LOG", log); vi.stubEnv("FAKE_CLAUDE_S2_RELEASE", release);
  vi.stubEnv("FAKE_CLAUDE_S2_FAIL", fail ? "1" : "0"); vi.stubEnv("FAKE_CLAUDE_S2_INCOMING", incoming ?? "");
  vi.stubEnv("FAKE_CLAUDE_S2_UNSUPPORTED", unsupported ? "1" : "0");
  vi.stubEnv("CLAUDE_CONFIG_DIR", root); vi.stubEnv("MURAGE_CLOUD_ROLE", "");
  const instance = await ClaudeDriver.create({ instanceId: randomUUID(), displayName: "isolated S2", enabled: true,
    environment: { FAKE_CLAUDE_S2_LOG: log, FAKE_CLAUDE_S2_RELEASE: release,
      FAKE_CLAUDE_S2_FAIL: fail ? "1" : "0", FAKE_CLAUDE_S2_INCOMING: incoming ?? "",
      FAKE_CLAUDE_S2_UNSUPPORTED: unsupported ? "1" : "0" }, config: { cli, permissionMode: "acceptEdits" } });
  const events = recordEvents(instance.adapter);
  const bindings: Array<ReturnType<typeof consumingFixture>> = [];
  cleanup.push(() => { for (const f of bindings) f.close(); });
  cleanup.push(async () => { events.stop(); await instance.dispose(); });
  const threadId = randomUUID(), botId = randomUUID();
  function turn(text: string): SendTurnInput {
    const f = consumingFixture(undefined, { threadId, botId }); bindings.push(f);
    const caps = new InternalCapabilities(); caps.begin(botId, threadId, f.binding.identity.dispatchGeneration);
    const input: SendTurnInput = { text, threadId, cwd: root, draftOnly: true, releaseBinding: f.binding, providerRoute,
      mountAdmission: createMcpMountAdmission(f.binding, createProxyReleaseAuthority(caps), "http://127.0.0.1:1"),
      integrations: { composio: { command: process.execPath, args: ["-e", mountCode], env: {} } } };
    return fencedTurnInput({ ...input, prompt: buildPrompt(f.turn, [promptPart(input.text, [noneRef("owner-turn")])]) },
      { db: f.f.db, retained: f.turn, reader: checkedOpenTurns(f.turn)[0]!.reader! });
  }
  const rows = (): Array<{ pid: number; frame: any }> => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
  const first = await instance.adapter.sendTurn(turn("first"));
  await events.until(e => e.type === "turn.completed" && e.turnId === first.turnId);
  await expect.poll(() => rows().find(r => r.frame.type === "user"), {
    timeout: 20_000, message: "S2 production fixture must receive the first user frame",
  }).toBeDefined();
  const userFrame = rows().find(r => r.frame.type === "user");
  expect(userFrame, "S2 production fixture first user frame").toBeDefined();
  const pid = userFrame!.pid;
  return { instance, events, turn, rows, pid, threadId, release, failChild, bindings, cli, holdConnector };
}
it("T-S2-S1-PARITY-ELIGIBILITY: unsupported production Claude uses cold processes and never reconnects", async () => {
  const x = await fixture(false, undefined, true);
  await x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 2);
  expect(x.rows().filter(r => r.frame.type === "user")[1]!.pid).not.toBe(x.pid);
  expect(x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect")).toBe(false);
}, 60_000);
it.each([false, true])("T-S2-STEER-MID-BARRIER runtime: production settlement, prompt-first and cold=%s", async fail => {
  const x = await fixture(fail);
  const sent = x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  expect(hasClaudeS2Pending(x.threadId)).toBe(true);
  expect(claudeS2HasLiveTurn(x.threadId)).toBe(false);
  // M-TURN-STARTED-EARLY must fail here, while a real child holds reconnect.
  expect(x.events.events.filter(e => e.type === "turn.started")).toHaveLength(1);
  const adapter = claudeS2SteerAdapter(x.threadId)!;
  const fence = vi.fn();
  const one = adapter.steer(x.threadId, "steer-one", fence);
  const two = adapter.steer(x.threadId, "steer-two", fence);
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first"]);
  writeFileSync(x.release, "release");
  await sent; expect(await one).toBe(true); expect(await two).toBe(true);
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 4);
  const users = x.rows().filter(r => r.frame.type === "user");
  expect(users.map(r => r.frame.message.content)).toEqual(["first", "second", "steer-one", "steer-two"]);
  expect(users[1]!.pid === x.pid).toBe(!fail);
  // MAIN RULING 1115-RECALL-R5 (GrokBuild)
  expect(fence).toHaveBeenCalledTimes(6); // admission, preparation and actual write
  expect(x.bindings.every(f => f.refusals === 0)).toBe(true);
}, 60_000);
it.each([false, true])("T-S2-DEFERRED-FENCE: revoked queued steer writes no bytes, cold=%s", async fail => {
  const x = await fixture(fail);
  const sent = x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  let valid = true;
  const fence = vi.fn(() => { if (!valid) throw new Error("MEMORY_CONTEXT_REVOKED"); });
  const held = claudeS2SteerAdapter(x.threadId)!.steer(x.threadId, "revoked-steer", fence);
  expect(fence).toHaveBeenCalledOnce();
  valid = false;
  writeFileSync(x.release, "release");
  await sent;
  expect(await held).toBe(false);
  expect(fence).toHaveBeenCalledTimes(2);
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 2);
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first", "second"]);
}, 60_000);
it("T-S2-BARRIER-CHILD-EXIT: startup death retires before supervision, then uses fresh cold admission", async () => {
  const x = await fixture(false);
  writeFileSync(x.failChild, "fail this generation only");
  await x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 2);
  const users = x.rows().filter(r => r.frame.type === "user");
  expect(users[1]!.pid).not.toBe(x.pid);
  expect(users.map(r => r.frame.message.content)).toEqual(["first", "second"]);
  expect(x.bindings.every(f => f.refusals === 0)).toBe(true);
}, 60_000);
it.each(["elicitation", "can_use_tool"])("T-S2-ELICIT-MID-BARRIER runtime: %s produces cold without a warm response", async incoming => {
  const x = await fixture(false, incoming);
  let held: Promise<boolean> | undefined;
  // Capture arrival before the request-triggered fallback consumes the queue.
  const sent = x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => hasClaudeS2Pending(x.threadId));
  expect(claudeS2HasLiveTurn(x.threadId)).toBe(false);
  held = claudeS2SteerAdapter(x.threadId)!.steer(x.threadId, "steer");
  expect(x.events.events.filter(e => e.type === "turn.started")).toHaveLength(1);
  writeFileSync(x.release + ".incoming", "send request");
  await sent; expect(await held).toBe(true);
  await until(() => x.rows().some(r => r.pid !== x.pid && r.frame.type === "user"));
  expect(x.rows().filter(r => r.pid === x.pid && (r.frame.type === "user" || r.frame.type === "control_response"))
    .map(r => r.frame.message?.content)).toEqual(["first"]);
  expect(x.bindings.every(f => f.refusals === 0)).toBe(true);
}, 60_000);
it("T-S2-STEER-MID-BARRIER release window: turn.started listener stays behind the prompt", async () => {
  const x = await fixture(false);
  let windowInput: Promise<unknown> | undefined;
  const off = x.instance.adapter.onEvent(event => {
    if (event.type === "turn.started" && hasClaudeS2Pending(x.threadId)) {
      windowInput = x.instance.adapter.steer!(x.threadId, "window-steer");
    }
  });
  cleanup.push(off);
  const sent = x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  writeFileSync(x.release, "release"); await sent;
  expect(windowInput).toBeDefined(); expect(await windowInput).toBe(true);
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 3);
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first", "second", "window-steer"]);
}, 60_000);

it("T-S2-STOP-AT-START: cancellation during release resolves without writing the prompt", async () => {
  const x = await fixture(false);
  const off = x.instance.adapter.onEvent(event => {
    if (event.type === "turn.started" && hasClaudeS2Pending(x.threadId)) void x.instance.adapter.interruptTurn(x.threadId);
  });
  cleanup.push(off);
  const sending = x.instance.adapter.sendTurn(x.turn("second"));
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  writeFileSync(x.release, "release");
  const sent = await sending;
  const done = await x.events.until(e => e.type === "turn.completed" && e.turnId === sent.turnId);
  expect(done).toMatchObject({ stopReason: "cancelled" });
  expect(x.events.events.filter(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toHaveLength(1);
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first"]);
}, 60_000);

it("H275: Stop during S2 admission listing skips mount reconnect and confirms close", async () => {
  const x = await fixture(false);
  const firstTurn = x.events.events.find(e => e.type === "turn.completed")!;
  expect(await x.instance.adapter.awaitTurnTeardown!(x.threadId, firstTurn.turnId)).toEqual({ closeConfirmed: true });

  let enter!: () => void;
  let release!: (pids: Set<number>) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const listing = new Promise<Set<number>>(resolve => { release = resolve; });
  const inspect = vi.spyOn(processTree, "untrackedDescendants").mockImplementationOnce(() => {
    enter();
    return listing;
  });
  let launches = 0;
  heldProbe.launched = () => { launches++; };
  const wire: string[] = [];
  stdinProbe.write = frame => { wire.push(frame); };
  const sending = x.instance.adapter.sendTurn(x.turn("second"));
  try {
    await Promise.race([entered, sending.then(() => { throw new Error("Dispatch did not reach the S2 admission listing"); })]);
    const stopped = x.instance.adapter.interruptTurn(x.threadId);
    release(new Set());
    const completed = await x.events.until(e => e.type === "turn.completed" && e.turnId !== firstTurn.turnId);
    expect(await stopped).toEqual({ closeConfirmed: true });
    expect(completed).toMatchObject({ stopReason: "cancelled" });
    expect(x.events.events.filter(e => e.type === "turn.completed" && e.turnId === completed.turnId)).toHaveLength(1);
    expect(launches).toBe(0);
    expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first"]);
    expect(wire.filter(frame => frame.includes('"subtype":"mcp_reconnect"'))).toEqual([]);
  } finally {
    release(new Set());
    inspect.mockRestore();
    await sending.catch(() => undefined);
  }
}, 60_000);

it("T-S2-KEY-CHANGE: confirmed retirement precedes a fresh mounted process", async () => {
  const x = await fixture(false);
  const sent = await x.instance.adapter.sendTurn({ ...x.turn("second"), sessionReset: true });
  await until(() => x.rows().filter(r => r.frame.type === "user").length === 2);
  expect(x.rows().filter(r => r.frame.type === "user")[1]!.pid).not.toBe(x.pid);
  expect(x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect")).toBe(false);
  expect(() => process.kill(x.pid, 0)).toThrow();
  expect(x.events.events.filter(e => e.type === "turn.started" && e.turnId === sent.turnId)).toHaveLength(1);
}, 60_000);

it.each([false, true])("R1-S2 actual prompt and held steer own the DB writer, cold=%s", async fail => {
  const x = await fixture(fail);
  const input = x.turn("second");
  const f = x.bindings.at(-1)!;
  f.f.db.exec("PRAGMA journal_mode=WAL");
  const other = new DatabaseSync(String(f.f.db.prepare("PRAGMA database_list").get()!.file));
  other.exec("PRAGMA busy_timeout=0");
  cleanup.push(() => other.close());
  const observed: Array<{ text: string; locked: boolean; transaction: boolean }> = [];
  stdinProbe.write = wire => {
    const frame = JSON.parse(wire);
    if (frame.type !== "user") return;
    let locked = false;
    try { other.exec("BEGIN IMMEDIATE; COMMIT"); } catch (error) { locked = /busy|locked/i.test(String(error)); }
    observed.push({ text: frame.message.content, locked, transaction: f.f.db.isTransaction });
  };
  const sending = x.instance.adapter.sendTurn(input);
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  const before = f.budget.counts;
  const prompt = buildPrompt(f.turn, [promptPart("held-owner-text", [noneRef("owner-turn")])]);
  const steer = steerBuilt(claudeS2SteerAdapter(x.threadId)!, x.threadId, prompt,
    { db: f.f.db, retained: f.turn, reader: checkedOpenTurns(f.turn)[0]!.reader! });
  expect(f.budget.counts.attempts).toBe(before.attempts);
  writeFileSync(x.release, "release");
  await sending; expect(await steer).toBe(true);
  expect(observed).toEqual([
    { text: "second", locked: true, transaction: true },
    { text: "held-owner-text", locked: true, transaction: true },
  ]);
  expect(f.budget.counts.attempts - before.attempts).toBe(2);
  other.exec("BEGIN IMMEDIATE; COMMIT");
  f.flip();
  const denied = await steerBuilt(x.instance.adapter, x.threadId, prompt,
    { db: f.f.db, retained: f.turn, reader: checkedOpenTurns(f.turn)[0]!.reader! });
  expect(denied).toBe(false); expect(observed).toHaveLength(2);
}, 60_000);

it("R1-S2 Stop inside the writer owner prevents an emitted charge", async () => {
  const x = await fixture(false), input = x.turn("second"), f = x.bindings.at(-1)!;
  const owner = input.fencedWrite!;
  let stopped = false;
  input.fencedWrite = (write, validate, bytes) => owner(write, context => {
    if (!stopped) { stopped = true; void x.instance.adapter.interruptTurn(x.threadId); }
    validate?.(context);
  }, bytes);
  const sending = x.instance.adapter.sendTurn(input);
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  const before = f.budget.counts.attempts;
  writeFileSync(x.release, "release");
  await sending;
  expect(stopped).toBe(true);
  expect(f.budget.counts.attempts).toBe(before);
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first"]);
  expect(f.refusals).toBe(0);
}, 60_000);

it("T-S2-STOP-DURING-RECONNECT: exact pending Stop retires the kept process without a prompt", async () => {
  const x = await fixture(false), input = x.turn("second");
  const sending = x.instance.adapter.sendTurn(input);
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  const stopping = x.instance.adapter.interruptTurn(x.threadId);
  const outcome = await Promise.allSettled([sending, stopping]);
  expect(outcome[0]!.status).toBe("fulfilled");
  const sent = (outcome[0] as PromiseFulfilledResult<{ turnId: string }>).value;
  expect(await x.events.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ stopReason: "cancelled" });
  expect(x.rows().filter(r => r.frame.type === "user").map(r => r.frame.message.content)).toEqual(["first"]);
  expect(() => process.kill(x.pid, 0)).toThrow();
  expect(x.bindings.at(-1)!.refusals).toBe(0);
}, 60_000);

it("T-S2-LATENCY-OFFLINE: measure reconnect release and cold fallback at actual stdin enqueue", async () => {
  const samples: Array<{ cold: boolean; dispatchMs: number; releaseToPromptMs: number }> = [];
  for (const cold of [false, true]) {
    for (let sample = 0; sample < 3; sample++) {
      const x = await fixture(cold);
      let promptAt = 0;
      stdinProbe.write = wire => { if (JSON.parse(wire).type === "user") promptAt ||= performance.now(); };
      const dispatchAt = performance.now();
      const sending = x.instance.adapter.sendTurn(x.turn("second"));
      await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
      expect(promptAt).toBe(0);
      const releaseAt = performance.now(); writeFileSync(x.release, "release");
      await sending;
      await until(() => x.rows().filter(r => r.frame.type === "user").length === 2);
      const pid = x.rows().filter(r => r.frame.type === "user")[1]!.pid;
      expect(pid === x.pid).toBe(!cold);
      expect(promptAt).toBeGreaterThanOrEqual(releaseAt);
      expect(x.bindings.every(f => f.refusals === 0)).toBe(true);
      samples.push({ cold, dispatchMs: promptAt - dispatchAt, releaseToPromptMs: promptAt - releaseAt });
      await x.instance.dispose();
      expect(() => process.kill(pid, 0)).toThrow();
      stdinProbe.write = undefined;
    }
  }
  // Measurements on a shared fake-CLI runner are evidence, not production
  // performance qualification or an invented real-CLI latency threshold.
  const receipt = { kind: "offline-stdin-enqueue", platform: process.platform, arch: process.arch, samples };
  console.info(`S2_OFFLINE_LATENCY ${JSON.stringify(receipt)}`);
  if (process.env.MURAGE_QUAL_S2_LATENCY) appendFileSync(process.env.MURAGE_QUAL_S2_LATENCY, JSON.stringify(receipt) + "\n");
  expect(samples).toHaveLength(6);
}, 120_000);

// The server can release a completed turn after a checked pool handoff. A
// failed idle inspection instead keeps ownership until the real child closes.
it.each([true, false])("S2 exact-turn lease waits for idle inspection, reusable=%s", async reusable => {
  let release!: (value: Set<number> | null) => void;
  const inspected = new Promise<Set<number> | null>(resolve => { release = resolve; });
  const inspect = vi.spyOn(processTree, "untrackedDescendants").mockImplementation(() => inspected);
  try {
    const x = await fixture(false);
    const completed = x.events.events.find(event => event.type === "turn.completed")!;
    const turnId = completed.turnId!;
    let confirmed = false, closed = false;
    const proof = x.instance.adapter.awaitTurnTeardown!(x.threadId, turnId).then(result => { confirmed = true; return result; });
    const close = x.instance.adapter.awaitTurnClose!(x.threadId, turnId).then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(confirmed).toBe(false);
    expect(closed).toBe(false);
    expect(() => process.kill(x.pid, 0)).not.toThrow();
    release(reusable ? new Set() : null);
    expect(await proof).toEqual({ closeConfirmed: true });
    await close;
    if (reusable) expect(() => process.kill(x.pid, 0)).not.toThrow();
    else expect(() => process.kill(x.pid, 0)).toThrow();
  } finally { release(null); inspect.mockRestore(); }
}, 30_000);

// MAIN-RULING :30772/:30794 (q1026-fxA1f-r8 EVIDENCE.md): holds the S2 cold successor at its pre-launch step (warmPool.beforeSpawn,
// the await just before the bounded check at claude.ts:5783) until the kept CLI's close handler has quarantined it: the kept child
// emitted close (its handler, claude.ts:7048, runs first) and every relay stop verdict for it has settled, the handler's own one
// (claude.ts:7060) unconfirmed, so :7063 -> :7039 followed in that continuation. A successor fence that meets the quarantine asks
// the kept relay again before the successor's engine spawns (confirmThreadStopped, claude.ts:3983); only then, while the successor
// waits, is the kept engine tree optionally confirmed. Real dispatch, driver, relay and bounds are unchanged; only the order is fixed.
function orderColdSuccessor(x: { cli: string }, keptPid: number, confirmEngine: boolean, atLaunch?: () => void) {
  const original = warmPool.beforeSpawn.bind(warmPool);
  const finish = CliMountRelay.prototype.finish;
  const verdicts: Array<Promise<boolean>> = [];
  let calls = 0, closed = false, released = false, launched = false, quarantinedFirst = false, fenced = false, refusedAfterClose = false;
  // r15 H2: the order of events on the real path, appended where each happens (the kept CLI's close, the quarantine its handler
  // sets from an unconfirmed relay verdict, the successor's pre-launch step), so a control can assert the order itself.
  // r16 H2 (ASTRA arev-foldA1fxf-ca609f0 #2): "kept-quarantined" is the close handler's own transition (quarantineSession,
  // claude.ts:7053-7055, called at :7082), seen on the kept session itself, which the handler hands to warmPool.release first
  // (:7068): its stop verdict is set unconfirmed (closedIs(false)) there and nowhere on the retire fence (admitAfterRetire).
  const order: string[] = [];
  const pool = warmPool.release.bind(warmPool);
  const poolSpy = vi.spyOn(warmPool, "release").mockImplementation(member => {
    const kept = member as { child?: { pid?: number }; closedIs?: (stopped: boolean) => void; closing?: boolean };
    if (kept.child?.pid === keptPid && kept.closedIs && !order.includes("kept-closed-handler")) {
      order.push("kept-closed-handler");
      const closedIs = kept.closedIs;
      kept.closedIs = stopped => { if (!stopped && !order.includes("kept-quarantined")) order.push("kept-quarantined"); closedIs(stopped); };
    }
    return pool(member);
  });
  const relaySpy = vi.spyOn(CliMountRelay.prototype, "finish").mockImplementation(function (this: CliMountRelay, cli) {
    const result = finish.call(this, cli);
    if (cli?.pid !== keptPid) return result;
    if (verdicts.length === 0) cli.once("close", () => { closed = true; order.push("kept-closed"); });
    // A held connector makes the retire's own wait (claude.ts:5367) outlast the kept close, so the quarantine can already be in
    // place at the successor's dispatch fence (claude.ts:5183), before its pre-launch step: that fence is then the one that asks.
    if ((released || refusedAfterClose) && !launched && !fenced) { fenced = true; if (confirmEngine) heldProbe.pid = null; }
    verdicts.push(result);
    void result.then(ok => { if (!ok && closed) refusedAfterClose = true; });
    return result;
  });
  heldProbe.launched = command => { if (command === x.cli && released && !launched) { launched = true; atLaunch?.(); } };
  const spy = vi.spyOn(warmPool, "beforeSpawn").mockImplementation(async opts => {
    order.push("successor-prep");
    if (calls++ === 0) {
      await until(() => closed);
      await new Promise(r => setImmediate(r));
      const stopped = await Promise.all(verdicts);
      await new Promise(r => setImmediate(r));
      // r16 H2 class sweep: the close handler's own quarantine transition, not only an unconfirmed relay verdict.
      quarantinedFirst = stopped.includes(false) && order.includes("kept-quarantined");
      released = true;
    }
    return original(opts);
  });
  cleanup.push(() => { spy.mockRestore(); relaySpy.mockRestore(); poolSpy.mockRestore(); });
  return { keptQuarantinedFirst: () => quarantinedFirst, successorFenced: () => fenced, order: () => [...order], note: (event: string) => { order.push(event); } };
}

// MAIN-RULING :30839 (ADDENDUM to :30838): each connector=false row must FORCE the unsafe order, the successor reaching its launch
// before the kept CLI's close handler quarantines the thread (the reverse of orderColdSuccessor), so the round base launches beside the
// withheld engine on every run and not only when the close loses a race. The kept child's "close" is swallowed here, kept in order,
// and replayed once the successor has launched or the send has settled; the kept process itself really ends, only its close event
// (claude.ts:7067, whose finishClose quarantines the thread at :7080) is late. Nothing else of dispatch, relay or bounds changes.
function holdKeptClose(keptPid: number) {
  const child = heldProbe.children.get(keptPid);
  if (!child) throw new Error("the kept engine child was not recorded");
  const emit = child.emit;
  const held: unknown[][] = [];
  let released = false;
  child.emit = function (this: typeof child, event: string | symbol, ...args: unknown[]) {
    if (!released && event === "close") { held.push([event, ...args]); return true; }
    return (emit as (...a: unknown[]) => boolean).call(this, event, ...args);
  } as typeof child.emit;
  const release = () => {
    if (released) return;
    released = true; child.emit = emit;
    for (const a of held) (emit as (...a: unknown[]) => boolean).apply(child, a);
  };
  cleanup.push(release);
  return { release, pending: () => !released && held.length };
}

// q1024-steerquar H1 (FABLE/ASTRA/OPUS 583d64b809, MAIN "owner sends never fail"): the owner's own send is never refused because
// this thread's kept CLI (and so its relay) cannot be confirmed stopped, at the S2 key-change retire (claude.ts retained CLI retire)
// or the S2 cold fallback. It goes on to a fresh process after the bounded wait; any other audience is still refused there.
// Entry: the registry's owner decorator over the real ClaudeDriver and the isolated S2 wire fixture.
// MAIN-RULING :30807: the held-connector rows run both audiences through the same launch admission (engine confirmed, connector held).
// MAIN-RULING :30838: the connector=false rows (kept engine withheld) are refused for both audiences after the bound, then the retry
// after the engine is gone runs to its reply on one fresh process.
it.each([
  ["key-change retire", false, true, false], ["key-change retire", false, false, false], ["cold fallback", true, true, false],
  ["cold fallback", true, false, true], ["cold fallback", true, true, true],
] as const)("q1024-steerquar H1 Claude S2 %s with the kept CLI unconfirmed: cold=%s owner=%s connector=%s", async (_row, cold, ownerTurn, connector) => {
  const x = await fixture(cold);
  // Before the instance is disposed: the held CLI really ends and its confirmation is no longer withheld.
  cleanup.push(() => { heldProbe.pid = null; try { process.kill(x.pid, "SIGKILL"); } catch {} });
  setOwnerTurnResolver(threadId => ownerTurn && threadId === x.threadId);
  cleanup.push(() => setOwnerTurnResolver(() => false));
  const adapter = decorateOwnerTurnInstance(x.instance).adapter;
  heldProbe.pid = x.pid;
  // MAIN-RULING :30772/:30794: the non-owner cold fallback runs in the fixed order that raced (the kept CLI's close handler
  // quarantines the thread before the successor's bounded pre-launch check, claude.ts:7039/:7063 then :5783-5793). Its engine tree
  // is confirmed while the successor waits, so only the mount hold remains; the withheld-engine order is the control below.
  let atLaunch: { held: number[]; running: number[]; relayHeld: boolean } | undefined;
  const connectors = new Set<number>();
  const order = connector ? orderColdSuccessor(x, x.pid, true, () => {
    const running = [...connectors].filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    atLaunch = { held: [...connectors], running, relayHeld: relayHeld(input) };
  }) : undefined;
  // MAIN-RULING :30794: in that row the kept CLI's connector of this turn is held on its own (it outlives its stdin and is never
  // signalled or confirmed), so the bot's relay hold stays while only the engine is confirmed. Read at the successor's launch.
  if (order) { writeFileSync(x.holdConnector, "hold"); heldProbe.connectors = connectors; }
  // The S2 wire fixture answers a fresh process's first prompt only when it says "first".
  const turnInput = () => cold ? x.turn("first again") : { ...x.turn("first again"), sessionReset: true };
  const input = turnInput();
  let launches = 0;
  // :30839: connector=false rows force the successor's launch before the kept close handler can quarantine.
  const forced = order ? undefined : holdKeptClose(x.pid);
  if (!order) heldProbe.launched = () => { launches++; setImmediate(forced!.release); };
  let dispatches = 0;
  const successorPreparation = connector ? undefined : vi.spyOn(warmPool, "beforeSpawn");
  if (successorPreparation) {
    observeClaudeWarmKeyForTests(() => { dispatches++; });
    cleanup.push(() => { observeClaudeWarmKeyForTests(null); successorPreparation.mockRestore(); });
  }
  const t0 = Date.now();
  const sent = adapter.sendTurn(input).then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
  const heldConnectorLaunch = async () => {
    await until(() => x.rows().some(r => r.pid !== x.pid && JSON.stringify(r.frame.message?.content ?? "").includes("first again")));
    expect(atLaunch, "the successor launched after its fence met the quarantine").toBeDefined();
    expect(atLaunch!.held, "the kept CLI's own connector of this turn was held").toHaveLength(1);
    expect(atLaunch!.running, "the kept CLI's connector is still running when the successor launches").toEqual(atLaunch!.held);
    expect(atLaunch!.relayHeld, "the kept CLI's relay hold is still in place when the successor launches").toBe(true);
    expect([...heldProbe.connectors!], "the successor started no second copy of the held connector").toEqual(atLaunch!.held);
  };
  if (cold) {
    await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
    writeFileSync(x.release, "release");
  }
  let turnId = await sent;
  if (!connector) {
    // MAIN-RULING :30838 on :30831 (flips this row): "When the kept engine tree is still unconfirmed after the existing 3 s bound
    // (CLAUDE_LAUNCH_CLEAR_WAIT_MS, claude.ts:3842), the same-send successor is refused with the existing retryable
    // CLAUDE_SESSION_NOT_STOPPED (claude.ts:3828) for owner and non-owner alike, and its prompt reaches no process."
    expect(turnId, "the same-send successor never launches beside the unconfirmed kept engine tree").toMatch(/^refused: .*CLAUDE_SESSION_NOT_STOPPED/);
    expect(Date.now() - t0, "refused only after the bounded wait").toBeGreaterThanOrEqual(3_000);
    expect(forced!.pending(), ":30839: the refusal came while the kept close was still withheld, not after its handler quarantined").toBe(1);
    forced!.release();
    expect(x.rows().filter(r => JSON.stringify(r.frame.message?.content ?? "").includes("first again")), "the refused prompt reached no process").toEqual([]);
    expect(launches, "no second engine was launched beside the kept one").toBe(0);
    expect({ dispatches, spawnPreparations: successorPreparation!.mock.calls.length },
      "the retire site refuses before cold redispatch or launch setup").toEqual({ dispatches: 1, spawnPreparations: 0 });
    // :30838 (d): "retry shortly" holds. The kept engine is gone, the same audience sends again and is answered by one fresh process.
    heldProbe.pid = null;
    try { process.kill(x.pid, "SIGKILL"); } catch {}
    turnId = await adapter.sendTurn(turnInput()).then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
    expect(turnId, "the retry after the kept engine is gone is not refused").not.toMatch(/^refused:/);
  } else if (!ownerTurn) {
    expect(turnId, "q1024-relayquar (MAIN: a held mount never blocks a turn): a non-owner send beside the unconfirmed kept CLI is not refused").not.toMatch(/^refused:/);
    if (cold) {
      expect(order!.successorFenced(), "the successor's fence met the kept CLI's quarantine, and only then was its engine confirmed").toBe(true);
      expect(order!.keptQuarantinedFirst(), "the kept CLI was quarantined before the cold successor's pre-launch step").toBe(true);
      await heldConnectorLaunch();
    }
    return;
  }
  if (connector) {
    expect(turnId, "the owner's send is never refused by its own kept CLI's unconfirmed stop").not.toMatch(/^refused:/);
    expect(order!.successorFenced(), "the owner successor's fence met the kept CLI's quarantine, and only then was its engine confirmed").toBe(true);
    expect(order!.keptQuarantinedFirst(), "the kept CLI was quarantined before the owner successor's pre-launch step").toBe(true);
    await heldConnectorLaunch();
  }
  const completed = await x.events.until(e => e.type === "turn.completed" && e.turnId === turnId, 30_000).catch((error: unknown) => {
    console.log(`DIAG events=${JSON.stringify(x.events.events.map(e => [e.type, (e as any).turnId, (e as any).message ?? (e as any).error ?? ""]))}`);
    console.log(`DIAG rows=${JSON.stringify(x.rows().map(r => [r.pid, r.frame.type, r.frame.request?.subtype ?? r.frame.message?.content ?? ""]))} held=${x.pid}`);
    throw error;
  });
  expect(completed, "the turn runs to its reply").toMatchObject({ ok: true });
  const users = x.rows().filter(r => r.frame.type === "user");
  const owned = users.filter(r => JSON.stringify(r.frame.message.content).includes("first again"));
  expect(owned.length, "the owner's prompt reached one process").toBe(1);
  expect(owned[0]!.pid, "a fresh process, not the unconfirmed kept CLI").not.toBe(x.pid);
  if (connector) return;
  // Only the kept CLI is unconfirmed; its mount child was confirmed gone, so the owner's relay starts that integration again.
  const notices = x.events.events.filter(e => e.type === "item.started" && (e as { toolKind?: string }).toolKind === "notice").map(e => String((e as { title?: string }).title));
  expect(notices, "no integration is dropped when only the kept CLI is unconfirmed").toEqual([]);
}, 90_000);

// MAIN-RULING :30772 control: the same non-owner cold fallback in the same order, but the kept CLI's engine tree is never
// confirmed. The successor stays fenced (1.0.1: never launch beside an unconfirmed older tree): refused only after the bounded
// wait, and its prompt reaches no process.
it("q1024-steerquar H1 Claude S2 cold fallback non-owner stays fenced while the kept engine tree is unconfirmed", async () => {
  const x = await fixture(true);
  cleanup.push(() => { heldProbe.pid = null; try { process.kill(x.pid, "SIGKILL"); } catch {} });
  setOwnerTurnResolver(() => false);
  cleanup.push(() => setOwnerTurnResolver(() => false));
  const adapter = decorateOwnerTurnInstance(x.instance).adapter;
  heldProbe.pid = x.pid;
  const order = orderColdSuccessor(x, x.pid, false);
  let launches = 0;
  heldProbe.launched = () => { launches++; };
  const t0 = Date.now();
  const sent = adapter.sendTurn(x.turn("first again")).then(({ turnId }) => turnId, (error: unknown) => { order.note("send-refused"); return `refused: ${String(error)}`; });
  await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
  writeFileSync(x.release, "release");
  const turnId = await sent;
  // MAIN-RULING :30838: the retire itself now runs the launch admission, so the successor no longer reaches the pre-launch step
  // this order staged (the race it fixed is closed); the refusal, the bound and the unreached prompt below are unchanged.
  // r15 H2 (ASTRA arev-foldA1fxf-1c92085, MAIN-RULING :30838 (e) keeps this ordered control): the order itself, not only zero launches.
  // The kept CLI closed and its handler quarantined the thread from the unconfirmed relay verdict BEFORE the send was refused, and the
  // successor never reached its pre-launch step (warmPool.beforeSpawn).
  const seen = order.order(); // kept closed, then quarantined, before the refusal; the successor's pre-launch step never ran
  // r16 H2: the close handler ran, its own quarantine transition followed and both came before the refusal (each event recorded where
  // it happens: the handler's warmPool.release, the kept session's closedIs(false), the kept child's close, the send's rejection).
  expect(seen, "the kept CLI was closed and quarantined, in that order, before the send was refused, and the successor never reached its pre-launch step").toEqual(["kept-closed-handler", "kept-closed", "kept-quarantined", "send-refused"]);
  expect(launches, "no second engine was launched beside the unconfirmed kept one").toBe(0);
  expect(turnId, "a non-owner successor never launches beside the unconfirmed kept engine tree").toMatch(/^refused: .*CLAUDE_SESSION_NOT_STOPPED/);
  expect(Date.now() - t0, "refused only after the bounded pre-launch wait").toBeGreaterThanOrEqual(3_000);
  expect(x.rows().filter(r => JSON.stringify(r.frame.message?.content ?? "").includes("first again")), "the refused prompt reached no process").toEqual([]);
}, 90_000);

// ASTRA arev-foldA1fxf-1c92085 H1 (MAIN r15): a failed nextGeneration() must not hand the send an engine-unconfirmed admission bypass.
// The real relay generation build fails (its first mount cannot be started); the kept engine tree is withheld from confirmation. The
// S2 cold fallback (claude.ts retire of kept.relay) must still ask the kept CLI's own tree, refuse after the bounded wait with the
// retryable CLAUDE_SESSION_NOT_STOPPED and launch nothing, for owner and non-owner alike. Entry: the owner decorator over the real
// ClaudeDriver; only the mount launcher of the successor generation is replaced, by one that fails.
it.each([false, true])("r15 H1 Claude S2 failed next generation with the kept engine unconfirmed is refused, never admitted: owner=%s", async ownerTurn => {
  const x = await fixture(false);
  cleanup.push(() => { heldProbe.pid = null; try { process.kill(x.pid, "SIGKILL"); } catch {} });
  setOwnerTurnResolver(threadId => ownerTurn && threadId === x.threadId);
  cleanup.push(() => setOwnerTurnResolver(() => false));
  const adapter = decorateOwnerTurnInstance(x.instance).adapter;
  heldProbe.pid = x.pid;
  const real = CliMountRelay.prototype.nextGeneration;
  let failedGenerations = 0;
  const generation = vi.spyOn(CliMountRelay.prototype, "nextGeneration").mockImplementation(function (this: CliMountRelay, turn, servers, secrets, onTicketFailure) {
    return real.call(this, turn, servers, secrets, onTicketFailure, () => { failedGenerations++; throw new Error("successor mount could not start"); });
  });
  cleanup.push(() => generation.mockRestore());
  let launches = 0;
  heldProbe.launched = () => { launches++; };
  const t0 = Date.now();
  const turnInput = () => x.turn("first again");
  const turnId = await adapter.sendTurn(turnInput()).then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
  expect(failedGenerations, "the real successor generation was built and failed").toBe(1);
  expect(turnId, "the send beside the unconfirmed kept engine is refused, not admitted").toMatch(/^refused: .*CLAUDE_SESSION_NOT_STOPPED/);
  expect(Date.now() - t0, "refused only after the bounded wait").toBeGreaterThanOrEqual(3_000);
  expect(launches, "no second engine was launched beside the kept one").toBe(0);
  expect(x.rows().filter(r => JSON.stringify(r.frame.message?.content ?? "").includes("first again")), "the refused prompt reached no process").toEqual([]);
  // "Retry shortly" holds: once the kept engine is gone the same audience is answered by one fresh process.
  generation.mockRestore();
  heldProbe.pid = null;
  try { process.kill(x.pid, "SIGKILL"); } catch {}
  const retried = await adapter.sendTurn(turnInput()).then(({ turnId }) => turnId, (error: unknown) => `refused: ${String(error)}`);
  expect(retried, "the retry after the kept engine is gone is not refused").not.toMatch(/^refused:/);
}, 90_000);

it.each([
  ["credential rotation", false, true], ["credential rotation", false, false],
  ["cold fallback", true, true], ["cold fallback", true, false],
] as const)("row 36: delayed S2 close after %s leaves the verified successor free to launch (cold=%s owner=%s)", async (_path, cold, ownerTurn) => {
  const route: NonNullable<SendTurnInput["providerRoute"]> = {
    connectionId: "fixture", revision: "1", preset: "anthropic", protocol: "anthropic",
    baseUrl: "http://127.0.0.1:1",
    model: "fixture-model", apiKey: randomUUID(),
  };
  const x = await fixture(cold, undefined, false, route);
  const child = heldProbe.children.get(x.pid)!;
  setOwnerTurnResolver(threadId => ownerTurn && threadId === x.threadId);
  heldProbe.pid = x.pid;
  heldProbe.engineProofAfterFirstAttempt = true;
  const adapter = decorateOwnerTurnInstance(x.instance).adapter;
  let releaseClose!: () => void;
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
  let closeHandler = false;
  let delayedVerdict: Promise<boolean> | undefined;
  child.prependOnceListener("close", () => { closeHandler = true; });
  const finish = CliMountRelay.prototype.finish;
  const finishSpy = vi.spyOn(CliMountRelay.prototype, "finish").mockImplementation(function (this: CliMountRelay, cli) {
    const result = finish.call(this, cli);
    if (cli !== child || !closeHandler) return result;
    closeHandler = false;
    delayedVerdict = result;
    return closeGate.then(() => result);
  });
  const create = CliMountRelay.create;
  const createSpy = vi.spyOn(CliMountRelay, "create").mockImplementation(async (...args) => {
    const successor = await create.apply(CliMountRelay, args);
    // Deliver the old relay's bounded result after the successor's engine-admission check.
    releaseClose();
    await new Promise<void>(resolve => setImmediate(resolve));
    return successor;
  });
  cleanup.push(() => {
    releaseClose();
    finishSpy.mockRestore();
    createSpy.mockRestore();
    heldProbe.pid = null;
    setOwnerTurnResolver(() => false);
  });
  const next = x.turn("first again");
  const sending = adapter.sendTurn(cold ? next : { ...next, providerRoute: { ...route, apiKey: randomUUID() } });
  const result = sending.then(({ turnId }) => ({ turnId }), (error: unknown) => ({ error: String(error) }));
  if (cold) {
    await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
    writeFileSync(x.release, "release");
  }
  const outcome = await result;
  expect(x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect")).toBe(cold);
  expect(delayedVerdict, "the real child close reached the delayed relay verdict").toBeDefined();
  expect(await delayedVerdict).toBe(false);
  expect(outcome, "old relay debt cannot block a successor whose predecessor engine was confirmed gone").toHaveProperty("turnId");
  if (!("turnId" in outcome)) throw new Error("fixture dispatch failed");
  expect(await x.events.until(e => e.type === "turn.completed" && e.turnId === outcome.turnId)).toMatchObject({ ok: true });
  const users = x.rows().filter(r => r.frame.type === "user");
  expect(users.map(r => r.frame.message.content)).toEqual(["first", "first again"]);
  expect(users[1]!.pid).not.toBe(x.pid);
}, 90_000);

it.each([
  ["key change", "before"], ["key change", "after"],
  ["cold fallback", "before"], ["cold fallback", "after"],
] as const)("late Stop during S2 %s, %s quarantine, fences dispatch until confirmation", async (path, order) => {
  const cold = path === "cold fallback";
  const x = await fixture(cold);
  const { adapter } = x.instance;
  heldProbe.pid = x.pid;
  let resume!: () => void, ready!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const interrupt = new Promise<void>(resolve => { ready = resolve; });
  // Delay only the pre-exit callers. The real close handler can observe the negative proof first.
  const finish = CliMountRelay.prototype.finish;
  const spy = vi.spyOn(CliMountRelay.prototype, "finish").mockImplementation(function (this: CliMountRelay, child) {
    const result = finish.call(this, child);
    if (child?.pid !== x.pid) return result;
    if (child.exitCode !== null || child.signalCode !== null) {
      if (order === "after") void result.then(() => setImmediate(ready));
      return result;
    }
    if (order === "before") ready();
    return paused.then(() => result);
  });
  cleanup.push(() => { resume(); spy.mockRestore(); heldProbe.pid = null; });
  const next = x.turn("second");
  const sending = adapter.sendTurn(cold ? next : { ...next, system: "Use a new style." });
  if (cold) {
    await until(() => x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect"));
    writeFileSync(x.release, "release");
  }
  await interrupt;
  expect(x.rows().some(r => r.frame.request?.subtype === "mcp_reconnect")).toBe(cold);
  const stopping = adapter.interruptTurn(x.threadId);
  resume();
  const [{ turnId }] = await Promise.all([sending, expect(stopping).rejects.toThrow("has not finished closing")]);
  expect(await x.events.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ stopReason: "cancelled" });
  expect(await adapter.awaitTurnTeardown!(x.threadId, turnId)).toMatchObject({ closeConfirmed: false });
  await expect(adapter.sendTurn(x.turn("first while held"))).rejects.toThrow("CLAUDE_SESSION_NOT_STOPPED");
  const users = () => x.rows().filter(r => r.frame.type === "user");
  expect(users().map(r => r.frame.message.content)).toEqual(["first"]);
  heldProbe.pid = null;
  await adapter.awaitTurnClose!(x.threadId, turnId);
  const sent = await adapter.sendTurn(x.turn("first!"));
  expect(await x.events.until(e => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
  expect(users().map(r => r.frame.message.content)).toEqual(["first", "first!"]);
  expect(users()[1]!.pid).not.toBe(x.pid);
}, 60_000);
