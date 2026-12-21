// P15 (MAIN-RULING n4:23776, rule: a fake engine alone never closes an engine row): the REAL Fuigo release binary driven
// through FuigoAgentDriver against a fixture model router and fixture stdio MCP servers on loopback, network disabled.
// Every home, store, model reply and credential is a fixture. Engine processes are counted from Node's own child_process
// channel in this process (every OS, the engine launched as is). On Linux and macOS the engine also runs under
// server/testing/fuigo-real-frametap.cjs, which logs every frame without a promptId, can inject one wrong frame (R3) and
// counts launches a second way; the two counts must agree. On Windows Murage launches only the checked fuigo.exe
// (core.ts launchExecutable), so the engine runs without the tap there (FUIGO_REAL_ENGINE_BARE=1 does the same on Linux and
// macOS). Windows runs the explicit cold control from MAIN-RULING n4:25705.
// Opt-in: FUIGO_REAL_ENGINE_BINARY = the real 1.0.51 (or later), FUIGO_REAL_ENGINE_BINARY_OLD = the real 1.0.50 (R10).
// FUIGO_REAL_ENGINE_REQUIRED=1 turns a missing binary into a failure instead of a skip.
// Owners: P15 warm reuse and these rows = q1026-acpwarm; the Fuigo engine = the Fuigo session; rulings = MAIN.
import { subscribe } from "node:diagnostics_channel";
import type { ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it as base, vi } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { cliProcessPid, pidAlive } from "../../procs.ts";
import { recordAdmittedEvents as recordEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { beginTurnTrace } from "../../turn-trace.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const BIN = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const BIN_OLD = process.env.FUIGO_REAL_ENGINE_BINARY_OLD ?? "";
const REQUIRED = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const OUT = process.env.FUIGO_REAL_ENGINE_OUT ?? join(tmpdir(), "fuigo-warm-real");
const TAG = process.env.FUIGO_REAL_ENGINE_TAG ?? "x";
const TAP = join(__dirname, "../../testing/fuigo-real-frametap.cjs");
const WIN = process.platform === "win32";
// The Windows launch shape (the engine file itself, no tap): always on Windows; FUIGO_REAL_ENGINE_BARE=1 runs it on Linux and macOS
const BARE = WIN || process.env.FUIGO_REAL_ENGINE_BARE === "1";
// MAIN-RULING n4:23833 (2): on the RC a skip counts as RED, so FUIGO_REAL_ENGINE_REQUIRED=1 never skips on any OS, Windows included.
const live = Boolean(BIN) || REQUIRED;
const it = (name: string, fn: () => Promise<void>, timeout: number) => base.skipIf(!WIN && !live)(name, async () => {
  expect(BIN, "FUIGO_REAL_ENGINE_BINARY (the real Fuigo 1.0.51) is required").toBeTruthy();
  await fn();
}, timeout);
// Every child process this test process creates (Murage's engine launches included), whatever launched it: Node publishes each
// ChildProcess on this channel. An engine turn process is one whose argv names the engine file with `agent ... stdio` (Windows:
// the job launcher's argv carries the engine file after "--"); the --version probe and the fixture servers are not.
const children: ChildProcess[] = [];
subscribe("child_process", message => { children.push((message as { process: ChildProcess }).process); });
const isEngine = (cp: ChildProcess, engine: string) => {
  const argv = [cp.spawnfile, ...(cp.spawnargs ?? [])].filter((a): a is string => typeof a === "string");
  const name = (a: string) => (WIN ? basename(a).toLowerCase() : a);
  const at = argv.findIndex(a => name(a) === name(engine));
  return at >= 0 && argv.slice(at + 1).includes("agent") && argv.slice(at + 1).includes("stdio");
};
useOutsideStoreFixture();
mkdirSync(OUT, { recursive: true });
const record = (name: string, value: unknown) => writeFileSync(join(OUT, `${TAG}-${name}.json`), JSON.stringify(value, null, 2) + "\n");

const MCP = `#!/usr/bin/env node
const fs=require("fs");const log=process.argv[2];let buf="";
process.stdin.on("data",d=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;
fs.appendFileSync(log,line+"\\n");const m=JSON.parse(line);const ok=r=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:r})+"\\n");
if(m.method==="initialize")setTimeout(()=>ok({protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fx",version:"1"}}),Number(process.env.MCP_DELAY_MS||0));
else if(m.method==="tools/list")ok({tools:[{name:"proof_echo",description:"Echo fixture",inputSchema:{type:"object",properties:{text:{type:"string"}}}}]});
else if(m.method==="tools/call")ok({content:[{type:"text",text:"ECHO_FIXTURE_OK"}]});
else if(m.id!==undefined)ok({});}});`;

type Step = { thread?: string; botId?: string; coldSetup?: boolean; model?: string; idleBeforeMs?: number; stop?: boolean };
// reuse "default" = the shipped default: no MURAGE_ACP_POOL and nothing written for either warm flag (P15 :35008)
type Opts = { bin?: string; turns: number; reuse: boolean | "default"; tool?: boolean; mcpDelay?: number; injectAt?: number; injectMethod?: string; step?: (n: number) => Step; gapMs?: number };

async function run(o: Opts) {
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  const scratch = join(fixture.info.dataDir, "proof");
  mkdirSync(scratch, { recursive: true });
  const spawnLog = join(scratch, "spawns.log"), mcpLog = join(scratch, "mcp.log"), tapLog = join(scratch, "tap.log");
  // POSIX: the tap wrapper is the configured engine file; Windows: the real fuigo.exe itself (no wrapper can stand in for it)
  const wrapper = BARE ? (o.bin ?? BIN) : join(scratch, "fuigo");
  if (!BARE) {
    writeFileSync(wrapper, `#!/bin/sh\ncase "$*" in *stdio*) echo "$$ $*" >> ${spawnLog} ;; esac\nexec ${process.execPath} ${TAP} ${o.bin ?? BIN} "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const firstChild = children.length;
  const engineChildren = () => children.slice(firstChild).filter(cp => isEngine(cp, wrapper));
  const engineSpawns = () => engineChildren().length;
  const tapSpawns = () => existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length : 0;
  writeFileSync(join(scratch, "mcp.cjs"), MCP);
  process.env.TAP_LOG = tapLog;
  process.env.TAP_COUNTER = join(scratch, "tap.counter");
  if (o.injectAt) { process.env.TAP_INJECT_AT = String(o.injectAt); process.env.TAP_INJECT_METHOD = o.injectMethod ?? "_fuigo/unlisted/changed"; }
  else { delete process.env.TAP_INJECT_AT; delete process.env.TAP_INJECT_METHOD; }
  let driver: Awaited<ReturnType<typeof FuigoAgentDriver.create>> | undefined;
  let events: ReturnType<typeof recordEvents> | undefined;
  let responder: ReturnType<typeof setInterval> | undefined;
  let offFirst: (() => void) | undefined;
  let turn = 0;
  // MAIN-RULING H102 GATE :23833 (1): EVERY model request counts whatever the route; an unknown route fails the row
  const calls: Array<{ turn: number; model: string; tools: string[]; path: string; toolResult: boolean }> = [];
  const unknownPaths: string[] = [], probes: string[] = [];
  let release: (() => void) | undefined;
  let holdTurn = 0;
  const model = createServer(async (req: IncomingMessage, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: ["fixture-model", "fixture-model-b"].map(id => ({ id, object: "model", owned_by: "fixture" })) }));
      return;
    }
    // a GET (the engine probes its base URL) carries no model: noted, never a model request
    if (req.method === "GET") { probes.push(`GET ${req.url}`); res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body: any = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
    const tools: Array<{ function?: { name?: string } }> = body.tools ?? [];
    // r48: only THIS turn's tool result counts (after the last user message); an earlier turn's result in the resumed or kept
    // history made every later turn answer in text, so R2 recorded 0 tool calls on every turn (r47 NEXT 0)
    const msgs: Array<{ role?: string; content?: unknown }> = body.messages ?? [];
    const thisTurn = msgs.slice(msgs.map(m => m.role).lastIndexOf("user") + 1);
    const hasToolResult = thisTurn.some(m => m.role === "tool");
    // MAIN-RULING :24343: the tool's RESULT reached the model this turn (the fixture server's text), not only "no error"
    const toolResult = thisTurn.some(m => m.role === "tool" && JSON.stringify(m.content ?? "").includes("ECHO_FIXTURE_OK"));
    calls.push({ turn, model: body.model, tools: tools.map(t => t.function?.name ?? "?"), path: String(req.url), toolResult });
    if (!req.url?.endsWith("/chat/completions")) { unknownPaths.push(`${req.method} ${req.url}`); res.writeHead(404).end(); return; }
    if (holdTurn === turn && turn > 0) await new Promise<void>(resolve => { release = resolve; req.on("close", resolve); });
    const echo = tools.find(t => /proof_echo/.test(t.function?.name ?? "")) ?? (tools.some(t => t.function?.name === "use_tool") ? { function: { name: "use_tool" } } : undefined);
    const callTool = o.tool && echo && !hasToolResult;
    const message = callTool
      ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: { name: echo!.function!.name, arguments: JSON.stringify(echo!.function!.name === "use_tool" ? { tool_name: "fx__proof_echo", tool_input: { text: "hi" } } : { text: "hi" }) } }] }
      : { role: "assistant", content: `PROOF_OK_${turn}` };
    const base = { id: "chatcmpl-fixture", created: 0, model: body.model };
    const finish = callTool ? "tool_calls" : "stop";
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      for (const [delta, finish_reason] of [[message, null], [{}, finish]]) res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
    }
  });
  const result: Record<string, unknown> = {};
  try {
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const port = (model.address() as { port: number }).port;
    const home = join(fixture.info.dataDir, "real-engine-home");
    const cwd = join(scratch, "work");
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const entry = (name: string, id: string) => [`[model."${name}"]`, `model = "${id}"`, `base_url = "http://127.0.0.1:${port}/v1"`, `name = "Offline ${name}"`, 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""];
    writeFileSync(join(home, ".fuigo", "config.toml"), [...entry("proof-fixture", "fixture-model"), ...entry("proof-fixture-b", "fixture-model-b")].join("\n"));
    ensureDirs();
    // reuse false = written false (an unwritten flag reads ON for Fuigo on Linux and macOS since :35008)
    setWarmAcpReuseSource(() => (o.reuse === true ? { warmAcpReuse: true } : o.reuse === false ? { warmAcpReuse: false } : {}));
    setWarmS2rSource(() => (o.reuse === true ? { warmS2r: true } : {}));
    if (o.reuse === true) process.env.MURAGE_ACP_POOL = "1"; else delete process.env.MURAGE_ACP_POOL;
    driver = await FuigoAgentDriver.create({ instanceId: "fuigo-proof", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only" },
      config: { cli: wrapper, fullAuto: false },
    });
    events = recordEvents(driver.adapter);
    const firstWordAt = new Map<string, number>();
    offFirst = driver.adapter.onEvent((e: Record<string, any>) => { if (e.type === "content.delta" && e.streamKind === "assistant_text" && !firstWordAt.has(e.turnId)) firstWordAt.set(e.turnId, Date.now()); });
    const answered = new Set<string>();
    responder = setInterval(() => {
      for (const e of events!.events as Array<Record<string, any>>) {
        if (e.type !== "request.opened" || answered.has(e.requestId)) continue;
        answered.add(e.requestId);
        const reply = e.folderTrust ? { behavior: "answer" as const, answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] } : { behavior: "allow" as const };
        void driver!.adapter.respondToRequest(e.threadId ?? "proof", e.requestId, reply).catch(() => undefined);
      }
    }, 50);
    const integrations = o.tool ? { custom: { fx: { command: process.execPath, args: [join(scratch, "mcp.cjs"), mcpLog], env: o.mcpDelay ? { MCP_DELAY_MS: String(o.mcpDelay) } : {} } } } : {};
    const cursors = new Map<string, string>();
    const turns: Array<Record<string, unknown>> = [];
    // turn 0 grants folder trust (the engine's first-visit card retires that process by design: reason=folder-trust-card); not counted
    for (turn = 0; turn <= o.turns; turn++) {
      const s = (turn > 0 ? o.step?.(turn) : undefined) ?? {};
      const thread = s.thread ?? "proof";
      if (s.coldSetup) delete process.env.MURAGE_ACP_POOL;
      if (s.idleBeforeMs) await new Promise(r => setTimeout(r, s.idleBeforeMs));
      if (s.stop) holdTurn = turn;
      const mcpCallsOf = () => existsSync(mcpLog) ? readFileSync(mcpLog, "utf8").split("\n").filter(l => l.includes('"tools/call"')).length : 0;
      const mcpBefore = mcpCallsOf();
      const spawnsBefore = engineSpawns(), tapBefore = tapSpawns();
      const t0 = Date.now();
      const cursor = cursors.get(thread);
      const acquisitions: string[] = [];
      if (WIN) beginTurnTrace(thread, line => {
        if (line.includes(" phase=engine.acquire ")) acquisitions.push(line.split(" cold=")[1]);
      });
      const started = await driver.adapter.sendTurn({ cwd, threadId: thread, model: s.model ?? "proof-fixture", text: `Turn ${turn}: reply with the fixture marker.`,
        ...(cursor ? { resumeCursor: cursor } : {}), ...(o.tool ? { integrations } : {}),
        hostPowerOwnerTurn: true, warmIdentity: { botId: s.botId ?? "bot-proof", audience: "owner", decidedOwner: true } } as never);
      let stop: unknown;
      if (s.stop) {
        const deadline = Date.now() + 30_000;
        while (!release && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
        stop = await driver.adapter.interruptTurn(thread, started.turnId).catch((error: Error) => `throw:${error.message}`) ?? "void";
        release?.(); release = undefined; holdTurn = 0;
      }
      const completed = await events.until(e => e.type === "turn.completed" && e.turnId === started.turnId, 120_000) as unknown as Record<string, unknown>;
      const firstWordMs = firstWordAt.get(started.turnId) ?? null;
      const sessionStarted = (events.events as unknown as Array<Record<string, any>>).filter(e => e.type === "session.started" && e.threadId === thread);
      if (sessionStarted.length) cursors.set(thread, sessionStarted[sessionStarted.length - 1].sessionId);
      const sessionId = sessionStarted.findLast(e => e.turnId === started.turnId)?.sessionId;
      const spawnsAfter = engineSpawns(), tapAfter = tapSpawns();
      const teardown = await driver.adapter.awaitTurnTeardown?.(thread, started.turnId);
      let windowsCold: { acquisitions: string[]; closeConfirmed: boolean; engineExited: boolean } | undefined;
      if (WIN) {
        expect(acquisitions, "cold engine acquire with platform refusal").toEqual(["true pooling=false poolable=false reason=pool-platform-disabled"]);
        expect(teardown?.closeConfirmed, "Windows confirms the finished engine closed").toBe(true);
        const launcher = engineChildren().at(-1);
        const enginePid = launcher && cliProcessPid(launcher);
        expect(enginePid, "the native launcher reported the actual engine PID").toBeTypeOf("number");
        const engineExited = enginePid !== undefined && !pidAlive(enginePid);
        expect(engineExited, "finished engine exited before the next turn").toBe(true);
        windowsCold = { acquisitions, closeConfirmed: teardown?.closeConfirmed === true, engineExited };
      }
      turns.push({ turn, thread, calls: calls.filter(c => c.turn === turn).length, mcpCalls: mcpCallsOf() - mcpBefore, toolResult: calls.some(c => c.turn === turn && c.toolResult), ok: completed.ok, stopReason: completed.stopReason, spawned: spawnsAfter - spawnsBefore, tapSpawned: BARE ? null : tapAfter - tapBefore, stop, firstWordMs: firstWordMs === null ? null : firstWordMs - t0,
        tools: calls.filter(c => c.turn === turn).flatMap(c => c.tools), models: [...new Set(calls.filter(c => c.turn === turn).map(c => c.model))], ...(!WIN ? { sessionId } : {}), ...(windowsCold ? { windowsCold } : {}) });
      await new Promise(resolve => setTimeout(resolve, o.gapMs ?? 3_000));
      if (s.coldSetup && o.reuse === true) process.env.MURAGE_ACP_POOL = "1";
    }
    const tap = existsSync(tapLog) ? readFileSync(tapLog, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
    if (existsSync(tapLog)) copyFileSync(tapLog, join(OUT, `${TAG}-tap-${Date.now()}.jsonl`));
    // with the tap: the wrapper's own launch log must tell the same count, turn by turn, as the channel (bare, the count stands alone)
    if (!BARE) expect(turns.map(t => t.tapSpawned), "engine launches: channel count = wrapper count").toEqual(turns.map(t => t.spawned));
    Object.assign(result, { unknownPaths, probes, lateCalls: calls.filter(c => c.turn > o.turns).length, bin: o.bin ?? BIN, spawnsAll: engineSpawns(), tapSpawnsAll: BARE ? null : tapSpawns(), platform: process.platform, bare: BARE, spawns: turns.slice(1).reduce((n, t) => n + (t.spawned as number), 0), trustTurn: turns[0], turns: turns.slice(1), tapMethods: [...new Set(tap.map((f: { method: string }) => f.method))], tapSample: tap.slice(0, 12), tapScoped: tap.filter((f: { scoped?: boolean }) => f.scoped).slice(0, 30) });
    return result;
  } finally {
    if (responder) clearInterval(responder);
    offFirst?.();
    events?.stop();
    await driver?.dispose();
    setWarmAcpReuseSource(() => undefined);
    setWarmS2rSource(() => undefined);
    delete process.env.MURAGE_ACP_POOL;
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}

const T = 900_000;
// TAP_INJECT_AT counts session/prompt responses from turn 0, so counted turn n is prompt n + 1
type TurnRow = { calls: number; mcpCalls: number; toolResult: boolean; turn: number; ok: boolean; spawned: number; firstWordMs: number | null; tools: string[]; models: string[]; stopReason: unknown; thread: string; sessionId?: string };
const rows = (r: Record<string, unknown>) => r.turns as TurnRow[];

it(WIN ? "R1 Windows cold control: 10 plain turns on the real engine = 10 spawns" : "R1 kept engine: 10 plain turns on the real engine = 1 spawn", async () => {
  if (WIN) vi.stubEnv("MURAGE_TURN_TRACE", "1");
  try {
    const r = await run({ turns: 10, reuse: true });
    record("R1", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    // MAIN-RULING :22537 (COST GATE) + :23833 (3): exactly one model request per plain answer, any route
    expect(r.unknownPaths, "R1 no model request on an unknown route").toEqual([]);
    expect(rows(r).map(t => t.calls), "R1 model requests per plain answer").toEqual(rows(r).map(() => 1));
    expect(r.spawns, "engine processes over 10 turns").toBe(WIN ? 10 : 1);
    if (WIN) expect(rows(r).map(t => t.spawned), "one Windows engine per completed turn").toEqual(rows(r).map(() => 1));
  } finally {
    if (WIN) vi.unstubAllEnvs();
  }
}, T);

if (!WIN) {
  // MAIN-RULING n4:24526: on the real 1.0.51 a mounted turn stays cold (the engine restarts the server Murage closed and
  // reports restart_failed; tool turns send tool_call_delta_chunk with no promptId), so every mounted turn spawns and the
  // tool still reaches every turn. Ledger P15s flips this row to 1 spawn on a Fuigo build without those two frames.
  it("R2 connectors mounted: 10 tool turns on the real 1.0.51 run cold every turn, the tool reaches every turn", async () => {
    const r = await run({ turns: 10, reuse: true, tool: true });
    record("R2", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.mcpCalls > 0), "the fixture server got a tools/call every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.toolResult), "the tool's result reached the model every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.spawned), "mounted turns are cold on 1.0.51 (n4:24526)").toEqual(rows(r).map(() => 1));
  }, T);

  // P15 on the shipped default (MAIN-RULING :35008, :35309 (a)): the real engine, no MURAGE_ACP_POOL, nothing written for either
  // warm flag. Two plain turns run on one engine (base before :35008 = 2 spawns).
  it("R1d shipped default: 2 plain turns on the real engine, nothing written, no env = 1 spawn", async () => {
    const r = await run({ turns: 2, reuse: "default" });
    record("R1d", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.calls), "R1d model requests per plain answer").toEqual([1, 1]);
    expect(rows(r).map(t => t.spawned), "R1d spawn per turn on the shipped default").toEqual([1, 0]);
  }, T);

  // DECIDED P15s (:25679) on the shipped default (FABLE :35201 NOTE, :35309 (b)): with warm reuse ON by default the decided-owner
  // mounted path is reachable without any env; every mounted turn still starts cold and the tool still reaches every turn.
  it("R2d shipped default: 10 mounted tool turns on the real engine, nothing written, no env, run cold every turn", async () => {
    const r = await run({ turns: 10, reuse: "default", tool: true });
    record("R2d", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.mcpCalls > 0), "R2d the fixture server got a tools/call every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.toolResult), "R2d the tool's result reached the model every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.spawned), "R2d mounted turns are cold on the shipped default (P15s :25679)").toEqual(rows(r).map(() => 1));
  }, T);

  it("R3 one wrong frame (unlisted method, no promptId) on turn 3 closes the process: turn 4 spawns", async () => {
    expect(BARE, "R3 injects its wrong frame through the POSIX frame tap; Windows launches only the checked fuigo.exe").toBe(false);
    const r = await run({ turns: 5, reuse: true, injectAt: 4 });
    record("R3", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.spawned), "spawn per turn").toEqual([1, 0, 0, 1, 0]);
  }, T);

  it("R4 Stop on turn 2 closes the kept engine; turn 3 starts cold and is kept after", async () => {
    const r = await run({ turns: 5, reuse: true, step: n => (n === 2 ? { stop: true } : {}) });
    record("R4", r);
    const t = rows(r);
    expect(t[1].ok === false || t[1].stopReason === "cancelled", "turn 2 stopped").toBe(true);
    expect([t[0], t[2], t[3], t[4]].every(x => x.ok)).toBe(true);
    expect(t.map(x => x.spawned), "spawn per turn").toEqual([1, 0, 1, 0, 0]);
  }, T);

  it("R5 model change on turn 3: the new model answers turn 3 on", async () => {
    const r = await run({ turns: 5, reuse: true, step: n => (n >= 3 ? { model: "proof-fixture-b" } : {}) });
    record("R5", r);
    const t = rows(r);
    expect(t.every(x => x.ok)).toBe(true);
    expect(t.map(x => x.models.join(",")), "model per turn").toEqual(["fixture-model", "fixture-model", "fixture-model-b", "fixture-model-b", "fixture-model-b"]);
    expect(t[3].spawned + t[4].spawned, "kept after the change").toBe(0);
    // a counter that reads 0 would pass the line above on its own: the change itself starts the new model's engine
    expect(t[2].spawned, "the model change starts one engine").toBe(1);
  }, T);

  it("R6 another active bot's chat starts its own engine; this chat keeps its own", async () => {
    // Prime the other chat cold so its measured turn starts from an established session.
    const r = await run({ turns: 6, reuse: true, step: n =>
      n === 1 || n === 4 ? { thread: "proof-other", botId: "bot-proof-other", coldSetup: n === 1 } : {} });
    record("R6", r);
    const t = rows(r).slice(1);
    expect(rows(r).every(x => x.ok)).toBe(true);
    expect(t[2].spawned, "the other chat starts its own engine").toBe(1);
    expect(t[1].spawned + t[3].spawned + t[4].spawned, "this chat stays on its engine").toBe(0);
  }, T);

  it("R6b switching established chats for one bot evicts the spare, resumes cold and then reuses", async () => {
    const info = vi.spyOn(console, "info");
    const closeOffsets: number[] = [];
    const spareCloses = () => info.mock.calls.flatMap(([line]) =>
      typeof line === "string" && /^acp close thread=\S+ reason=spare limit$/.test(line) ? [line] : []);
    try {
      // Establish both sessions before switching to the other chat on turn 4.
      const r = await run({ turns: 6, reuse: true, step: n => {
        if (n >= 4) closeOffsets.push(spareCloses().length);
        return n === 1 || n === 4 ? { thread: "proof-other", coldSetup: n === 1 } : {};
      } });
      const closes = spareCloses();
      const [switchAt, resumeAt, reuseAt] = closeOffsets;
      const closesByTurn = [closes.slice(switchAt, resumeAt), closes.slice(resumeAt, reuseAt), closes.slice(reuseAt)];
      record("R6b", { ...r, spareClosesOnTurns4To6: closesByTurn });
      const t = rows(r);
      expect(t.map(x => [x.ok, x.calls]), "one successful model reply on each turn").toEqual(t.map(() => [true, 1]));
      expect(t.map(x => x.spawned), "same-bot switch, cold resume and reuse spawns").toEqual([1, 1, 0, 1, 1, 0]);
      expect(closesByTurn, "exact spare-limit closes on switch, resume and reuse").toEqual([
        ["acp close thread=proof reason=spare limit"], ["acp close thread=proof-other reason=spare limit"], [],
      ]);
      const firstSession = t[1].sessionId, otherSession = t[0].sessionId;
      expect(new Set([firstSession, otherSession]).size).toBe(2);
      expect(t.map(x => x.sessionId), "switch and cold resume preserve each chat's session").toEqual([
        expect.any(String), expect.any(String), firstSession, otherSession, firstSession, firstSession,
      ]);
    } finally {
      info.mockRestore();
    }
  }, T);

  it("R7 a turn after 10 minutes idle runs on the kept engine", async () => {
    const r = await run({ turns: 3, reuse: true, step: n => (n === 3 ? { idleBeforeMs: 600_000 } : {}) });
    record("R7", r);
    expect(rows(r).every(x => x.ok)).toBe(true);
    expect(rows(r).map(x => x.spawned), "spawn per turn").toEqual([1, 0, 0]);
  }, 1_200_000);

  // MAIN-RULING n4:24526: a mounted turn is cold on 1.0.51, so the slow server is started again on every turn; whether it
  // reaches the conversation is GH03's row, not this one. Ledger P15s flips this row to "turn 2 on the kept engine".
  it("R8 GH03 slow server (12 s initialize) mounted: every turn runs cold on the real 1.0.51 and completes", async () => {
    const r = await run({ turns: 3, reuse: true, tool: true, mcpDelay: 12_000, gapMs: 13_000 });
    record("R8", r);
    const t = rows(r);
    expect(t.every(x => x.ok)).toBe(true);
    expect(t.map(x => x.spawned), "mounted turns are cold on 1.0.51 (n4:24526)").toEqual([1, 1, 1]);
  }, T);

  it("R9 time to first word: cold x10 vs kept x10", async () => {
    const cold = await run({ turns: 10, reuse: false });
    const kept = await run({ turns: 11, reuse: true });
    const c = rows(cold).map(x => x.firstWordMs), k = rows(kept).slice(1).map(x => x.firstWordMs);
    const med = (a: Array<number | null>) => { const s = a.filter((x): x is number => x !== null).sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    record("R9", { cold: c, kept: k, coldMedian: med(c), keptMedian: med(k), keptSpawns: kept.spawns, coldSpawns: cold.spawns });
    expect(cold.spawns, "cold run").toBe(10);
    expect(kept.spawns, "kept run").toBe(1);
  }, T);

  // MAIN-RULING P15 FLOOR :22545: the real 1.0.50 (prompt scope advertised, below the 1.0.51 floor) is never kept: every turn
  // spawns and works as today. 1.0.51 -> kept is R1. FUIGO_REAL_ENGINE_BINARY_OLD unset is RED, never a skip (:23833 (2)).
  it("R10 floor: the real Fuigo 1.0.50 with warm reuse on runs cold every turn", async () => {
    expect(BIN_OLD, "R10 needs the real 1.0.50 binary (FUIGO_REAL_ENGINE_BINARY_OLD)").toBeTruthy();
    const r = await run({ turns: 3, reuse: true, bin: BIN_OLD });
    record("R10", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.spawned), "R10 1.0.50 spawn per turn").toEqual([1, 1, 1]);
  }, T);

  it("R11 a cold turn reports the pool term that refused reuse and still answers", async () => {
    const info = vi.spyOn(console, "info");
    try {
      const r = await run({ turns: 1, reuse: false });
      expect(rows(r).map(t => [t.ok, t.calls, t.spawned])).toEqual([[true, 1, 1]]);
      expect(info.mock.calls.flat().filter(line => typeof line === "string" && line.startsWith("acp pool-refused ")))
        .toEqual(["acp pool-refused reason=pool-disabled", "acp pool-refused reason=pool-disabled"]);
    } finally {
      info.mockRestore();
    }
  }, T);
}
