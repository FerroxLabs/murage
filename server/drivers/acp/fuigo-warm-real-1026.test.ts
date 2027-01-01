// P15 (MAIN-RULING n4:23776, rule: a fake engine alone never closes an engine row): the REAL Fuigo release binary driven
// through FuigoAgentDriver against a fixture model router and fixture stdio MCP servers on loopback, network disabled.
// Every home, store, model reply and credential is a fixture. Engine processes are counted from Node's own child_process
// channel in this process (every OS, the engine launched as is). On Linux and macOS the engine also runs under
// server/testing/fuigo-real-frametap.cjs, which logs every frame without a promptId, can inject one wrong frame (R3) and
// counts launches a second way; the two counts must agree. On Windows Murage launches only the checked fuigo.exe
// (core.ts launchExecutable), so the engine runs without the tap there (FUIGO_REAL_ENGINE_BARE=1 does the same on Linux and
// macOS). Windows exercises P15w under MAIN-RULING n4:39409, including the explicit cold control.
// Opt-in: FUIGO_REAL_ENGINE_BINARY = the real 1.0.51 (or later), FUIGO_REAL_ENGINE_BINARY_OLD = the real 1.0.50 (R10).
// FUIGO_REAL_ENGINE_REQUIRED=1 turns a missing binary into a failure instead of a skip.
// Owners: P15 warm reuse and these rows = q1026-acpwarm; the Fuigo engine = the Fuigo session; rulings = MAIN.
import { connectedAppsServerName } from "../../../shared/connected-app-names.ts";
import { subscribe } from "node:diagnostics_channel";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it as base, vi } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { loadExclusionAddon, type NativeProcess } from "../../engine-exclusion.ts";
import { cliProcessPid, pidAlive } from "../../procs.ts";
import * as nativeTrace from "../native.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { recordAdmittedEvents as recordEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { beginTurnTrace } from "../../turn-trace.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { processParentsAndArgs } from "../process-tree.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { warmPool, windowsMeasure } from "../warm-pool.ts";
import * as windowsTable from "../win-process-table.ts";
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
if(process.platform==="win32")fs.writeFileSync(log+".pid",JSON.stringify({pid:process.pid,parent:process.ppid}));
process.stdin.on("data",d=>{buf+=d;let i;while((i=buf.indexOf("\\n"))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;
fs.appendFileSync(log,line+"\\n");const m=JSON.parse(line);const ok=r=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:r})+"\\n");
if(m.method==="initialize")setTimeout(()=>ok({protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fx",version:"1"}}),Number(process.env.MCP_DELAY_MS||0));
else if(m.method==="tools/list")ok({tools:[{name:"proof_echo",description:"Echo fixture",inputSchema:{type:"object",properties:{text:{type:"string"}}}}]});
else if(m.method==="tools/call")ok({content:[{type:"text",text:"ECHO_FIXTURE_OK"}]});
else if(m.id!==undefined)ok({});}});`;

const TERMINAL_CHILD = `
const { spawn } = require("node:child_process");
const { existsSync, renameSync, writeFileSync } = require("node:fs");
const [role, kind] = process.argv.slice(2);
const ready = __filename + ".json";
// libuv puts a child spawned without detached into the spawning process's kill-on-close job, so it dies when that process
// exits. detached skips that job without breaking away from the launcher job the child inherits.
const start = (role, detached = false) => spawn(process.execPath, [__filename, role, kind], { stdio: "ignore", windowsHide: true, detached });
if (role === "child") {
  setTimeout(() => {}, 120_000);
} else if (role === "parent") {
  const leaveChild = () => {
    const child = start("child", kind === "orphan");
    child.once("spawn", () => {
      writeFileSync(ready + ".tmp", JSON.stringify({ parent: process.pid, child: child.pid }));
      renameSync(ready + ".tmp", ready);
    });
    child.unref();
    if (kind === "linked") setTimeout(() => {}, 120_000);
  };
  if (process.argv[4] === "launcher-job") process.stdin.once("data", leaveChild);
  else if (process.argv[4] === "on-file") { const wait = setInterval(() => { if (existsSync(__filename + ".go")) { clearInterval(wait); leaveChild(); } }, 5); }
  else leaveChild();
} else {
  // The terminal command returns when this script exits; detached keeps the fixture parent (and so a linked child) alive.
  const parent = start("parent", true);
  if (kind === "orphan") parent.once("exit", code => {
    if (code === 0 && existsSync(ready)) console.log("PROOF_CHILD_READY");
  });
  else {
    parent.unref();
    const timer = setInterval(() => {
      if (!existsSync(ready)) return;
      clearInterval(timer);
      clearTimeout(deadline);
      console.log("PROOF_CHILD_READY");
    }, 25);
    const deadline = setTimeout(() => clearInterval(timer), 5_000);
  }
}`;

type Step = { thread?: string; botId?: string; coldSetup?: boolean; model?: string; idleBeforeMs?: number; stop?: boolean; nonOwner?: boolean };
// reuse "default" = the shipped default: no MURAGE_ACP_POOL and nothing written for either warm flag (P15 :35008)
type Opts = {
  bin?: string; turns: number; reuse: boolean | "default"; tool?: boolean; mcpDelay?: number;
  injectAt?: number; injectMethod?: string; step?: (n: number) => Step; gapMs?: number; windowsCold?: boolean;
  afterAcquire?: (turn: number, reused: boolean) => void;
  nativeList?: (list: NativeProcess[], enginePid: number | undefined) => NativeProcess[];
  /** "ordinary": the mounts every ordinary owner turn carries (agents and memory, MAIN-RULING :41024 (3)(a)), on fixture servers. */
  mounts?: "ordinary" | "browser-app";
  /** false: the fixture model answers in text and never calls a mounted tool (DESIGN-WINWARM-1221 W0: else B3 masks B2). */
  toolCalls?: false | ((turn: number) => boolean);
  /** Turn 2 uses the engine's own terminal to leave a fixture child. */
  terminalChild?: "linked" | "orphan";
  /** Called with the scratch folder before the first message. */
  prepared?: (terminalScript: string, mcpLog: string) => void;
  beforeSecondReply?: (launcher: ChildProcess, terminalScript: string) => Promise<void>;
  afterTurn?: (turn: number, engines: ChildProcess[], terminalChildPid?: number) => Promise<void>;
};

async function run(o: Opts) {
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  const scratch = join(fixture.info.dataDir, "proof");
  mkdirSync(scratch, { recursive: true });
  const spawnLog = join(scratch, "spawns.log"), mcpLog = join(scratch, "mcp.log"), tapLog = join(scratch, "tap.log");
  const mcpScript = join(scratch, WIN ? "fixture mcp.cjs" : "mcp.cjs");
  const terminalScript = join(scratch, "fixture-child.cjs");
  if (o.terminalChild || o.beforeSecondReply || o.prepared) writeFileSync(terminalScript, TERMINAL_CHILD);
  o.prepared?.(terminalScript, mcpLog);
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
  writeFileSync(mcpScript, MCP);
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
  let terminalChild: { pid: number; alive: boolean; parentAlive: boolean } | undefined;
  const nativeChildArgv = new Map<number, [shim: boolean, upstream: boolean]>();
  let release: (() => void) | undefined;
  const listMs: Array<[turn: number, ms: number]> = [];
  const jobListMs: Array<[turn: number, ms: number]> = [];
  const jobMembers: Array<[turn: number, images: string[] | null]> = [];
  let restoreLists: (() => void) | undefined;
  let holdTurn = 0;
  let secondReplySetup: Promise<void> | undefined;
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
    if (turn === 2 && o.terminalChild && thisTurn.some(m => m.role === "tool" && JSON.stringify(m.content ?? "").includes("PROOF_CHILD_READY"))) {
      const { child, parent } = JSON.parse(readFileSync(terminalScript + ".json", "utf8")) as { child: number; parent: number };
      terminalChild = { pid: child, alive: pidAlive(child), parentAlive: pidAlive(parent) };
    }
    // MAIN-RULING :24343: the tool's RESULT reached the model this turn (the fixture server's text), not only "no error"
    const toolResult = thisTurn.some(m => m.role === "tool" && JSON.stringify(m.content ?? "").includes("ECHO_FIXTURE_OK"));
    if (WIN && toolResult && existsSync(mcpLog + ".pid")) {
      const { pid, parent } = JSON.parse(readFileSync(mcpLog + ".pid", "utf8")) as { pid: number; parent: number };
      const engine = engineChildren().at(-1);
      const enginePid = engine && cliProcessPid(engine);
      const shim = windowsTable.nativeProcessList()?.find(child => child.ppid === enginePid && child.argv?.includes("--server"));
      const entries = await processParentsAndArgs(shim ? [pid, shim.pid] : [pid]);
      const matches = (child: number, ppid: number | undefined, wanted: string[]) => {
        const entry = entries?.get(child);
        return !!entry?.start && entry.ppid === ppid && entry.argv?.length === wanted.length
          && wanted.every((arg, i) => entry.argv?.[i] === arg);
      };
      nativeChildArgv.set(turn, [
        !!shim && matches(shim.pid, enginePid, [process.execPath, SPAWNED_PROXIES.cliMountShim, "--server", "fx"]),
        matches(pid, parent, [process.execPath, mcpScript, mcpLog]),
      ]);
    }
    calls.push({ turn, model: body.model, tools: tools.map(t => t.function?.name ?? "?"), path: String(req.url), toolResult });
    if (!req.url?.endsWith("/chat/completions")) { unknownPaths.push(`${req.method} ${req.url}`); res.writeHead(404).end(); return; }
    if (turn === 2 && o.beforeSecondReply) {
      secondReplySetup ??= o.beforeSecondReply(engineChildren().at(-1)!, terminalScript);
      await secondReplySetup.catch(() => undefined);
    }
    if (holdTurn === turn && turn > 0) await new Promise<void>(resolve => { release = resolve; req.on("close", resolve); });
    const echo = tools.find(t => /proof_echo/.test(t.function?.name ?? "")) ?? (tools.some(t => t.function?.name === "use_tool") ? { function: { name: "use_tool" } } : undefined);
    const terminal = turn === 2 && o.terminalChild ? `cmd /d /c call "${process.execPath}" "${terminalScript}" launch ${o.terminalChild}` : undefined;
    const shellTool = terminal && !hasToolResult ? (tools as Array<{ function?: { name?: string; parameters?: { properties?: Record<string, { type?: string }> } } }>).find(t => t.function?.name === "run_terminal_command") : undefined;
    const callTool = (o.tool || o.mounts) && (typeof o.toolCalls === "function" ? o.toolCalls(turn) : o.toolCalls !== false) && echo && !hasToolResult;
    // the browser and the app each get a call of their own, by the name the engine lists or through its use_tool
    const both = o.mounts === "browser-app" && callTool ? ["browser", connectedAppsServerName({})].map((server, index) => {
      const listed = tools.find(t => t.function?.name === `${server}__proof_echo`)?.function?.name;
      return { index, id: `call_${turn}_${index}`, type: "function", function: { name: listed ?? "use_tool", arguments: JSON.stringify(listed ? { text: "hi" } : { tool_name: `${server}__proof_echo`, tool_input: { text: "hi" } }) } };
    }) : undefined;
    const message = shellTool ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: { name: "run_terminal_command",
        arguments: JSON.stringify(Object.fromEntries(Object.entries(shellTool.function?.parameters?.properties ?? {}).flatMap(([key, spec]): Array<[string, unknown]> =>
          /command/i.test(key) && spec.type === "string" ? [[key, terminal!]] : /background/i.test(key) && spec.type === "boolean" ? [[key, false]] : []))) } }] }
      : both ? { role: "assistant", content: null, tool_calls: both }
      : callTool
      ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: { name: echo!.function!.name, arguments: JSON.stringify(echo!.function!.name === "use_tool" ? { tool_name: o.mounts ? "agents__proof_echo" : "fx__proof_echo", tool_input: { text: "hi" } } : { text: "hi" }) } }] }
      : { role: "assistant", content: `PROOF_OK_${turn}` };
    const base = { id: "chatcmpl-fixture", created: 0, model: body.model };
    const finish = callTool || shellTool ? "tool_calls" : "stop";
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
    if (o.reuse === true || o.windowsCold) process.env.MURAGE_ACP_POOL = "1"; else delete process.env.MURAGE_ACP_POOL;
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
    const integrations = o.tool ? { custom: { fx: { command: process.execPath, args: [mcpScript, mcpLog], env: o.mcpDelay ? { MCP_DELAY_MS: String(o.mcpDelay) } : {} } } }
      : o.mounts === "ordinary" ? { agents: { command: process.execPath, args: [mcpScript, mcpLog], env: {} }, memory: { command: process.execPath, args: [mcpScript, `${mcpLog}.memory`], env: {} } }
      : o.mounts === "browser-app" ? { agents: { command: process.execPath, args: [mcpScript, mcpLog], env: {} }, browser: { command: process.execPath, args: [mcpScript, `${mcpLog}.browser`], env: {} }, composio: { command: process.execPath, args: [mcpScript, `${mcpLog}.app`], env: {} } } : {};
    // MAIN-RULING :41024 (3)(d): every native process list the app reads, timed at the addon boundary, by turn
    const addon = WIN ? loadExclusionAddon() : null;
    const readList = addon?.processes;
    const readJob = addon?.jobPids;
    if (addon && readList) restoreLists = () => { addon.processes = readList; addon.jobPids = readJob; };
    if (addon && readList) addon.processes = () => {
      const started = performance.now();
      const list = readList.call(addon);
      listMs.push([turn, performance.now() - started]);
      const engine = engineChildren().at(-1);
      return list && o.nativeList ? o.nativeList(list, engine && cliProcessPid(engine)) : list;
    };
    if (addon && readJob) addon.jobPids = (...args) => {
      const started = performance.now();
      let pids: number[] | null = null;
      try { return pids = readJob.call(addon, ...args); }
      finally {
        jobListMs.push([turn, performance.now() - started]);
        // which images the job held, read after the timed call (attribution only)
        const names = new Map((readList?.call(addon) ?? []).map(p => [p.pid, (p.exe ?? p.comm ?? "?").split(/[\\/]/).pop()]));
        jobMembers.push([turn, pids ? pids.map(pid => names.get(pid) ?? "gone") : null]);
      }
    };
    const cursors = new Map<string, string>();
    const turns: Array<Record<string, unknown>> = [];
    // turn 0 grants folder trust (the engine's first-visit card retires that process by design: reason=folder-trust-card); not counted
    for (turn = 0; turn <= o.turns; turn++) {
      const s = (turn > 0 ? o.step?.(turn) : undefined) ?? {};
      const thread = s.thread ?? "proof";
      if (s.coldSetup) delete process.env.MURAGE_ACP_POOL;
      if (s.idleBeforeMs) await new Promise(r => setTimeout(r, s.idleBeforeMs));
      if (s.stop) holdTurn = turn;
      const mcpCallsOf = (log = mcpLog) => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(l => l.includes('"tools/call"')).length : 0;
      const mcpBefore = mcpCallsOf(), pairOf = () => [mcpCallsOf(`${mcpLog}.browser`), mcpCallsOf(`${mcpLog}.app`)], pairBefore = pairOf();
      const spawnsBefore = engineSpawns(), tapBefore = tapSpawns();
      const t0 = Date.now();
      const cursor = cursors.get(thread);
      const acquisitions: string[] = [];
      if (WIN) beginTurnTrace(thread, line => {
        if (!line.includes(" phase=engine.acquire ")) return;
        const detail = line.split(" cold=")[1] ?? "";
        acquisitions.push(detail);
        o.afterAcquire?.(turn, detail.startsWith("false "));
      });
      const started = await driver.adapter.sendTurn({ cwd, threadId: thread, model: s.model ?? "proof-fixture", text: `Turn ${turn}: reply with the fixture marker.`,
        ...(cursor ? { resumeCursor: cursor } : {}), ...(o.tool || o.mounts ? { integrations } : {}), ...(o.mounts === "browser-app" ? { releaseBrowserClaim: async () => true } : {}),
        hostPowerOwnerTurn: !s.nonOwner, warmIdentity: { botId: s.botId ?? "bot-proof", audience: s.nonOwner ? "non-owner" : "owner", decidedOwner: !s.nonOwner } } as never);
      let stop: unknown;
      if (s.stop) {
        const deadline = Date.now() + 30_000;
        while (!release && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
        stop = await driver.adapter.interruptTurn(thread, started.turnId).catch((error: Error) => `throw:${error.message}`) ?? "void";
        release?.(); release = undefined; holdTurn = 0;
      }
      const completed = await events.until(e => e.type === "turn.completed" && e.turnId === started.turnId, 120_000) as unknown as Record<string, unknown>;
      if (turn === 2) await secondReplySetup;
      let reply = "";
      for (const e of events.events) {
        if (e.turnId !== started.turnId || !("streamKind" in e) || e.streamKind !== "assistant_text") continue;
        if (e.type === "content.reset") reply = "";
        if (e.type === "content.delta") reply += e.delta;
      }
      const firstWordMs = firstWordAt.get(started.turnId) ?? null;
      const sessionStarted = (events.events as unknown as Array<Record<string, any>>).filter(e => e.type === "session.started" && e.threadId === thread);
      if (sessionStarted.length) cursors.set(thread, sessionStarted[sessionStarted.length - 1].sessionId);
      const sessionId = sessionStarted.findLast(e => e.turnId === started.turnId)?.sessionId;
      const spawnsAfter = engineSpawns(), tapAfter = tapSpawns();
      const teardown = await driver.adapter.awaitTurnTeardown?.(thread, started.turnId);
      let windowsCold: { acquisitions: string[]; closeConfirmed: boolean; engineExited: boolean } | undefined;
      if (WIN && o.windowsCold) {
        expect(acquisitions, "Windows explicit off keeps the legacy pool override cold").toEqual(["true pooling=false poolable=false reason=pool-platform-disabled"]);
      }
      if (WIN && (o.windowsCold || o.tool)) {
        expect(teardown?.closeConfirmed, "Windows confirms the finished engine closed").toBe(true);
        const launcher = engineChildren().at(-1);
        const enginePid = launcher && cliProcessPid(launcher);
        expect(enginePid, "the native launcher reported the actual engine PID").toBeTypeOf("number");
        const engineExited = enginePid !== undefined && !pidAlive(enginePid);
        expect(engineExited, "finished engine exited before the next turn").toBe(true);
        windowsCold = { acquisitions, closeConfirmed: teardown?.closeConfirmed === true, engineExited };
      }
      turns.push({ turn, thread, reply, calls: calls.filter(c => c.turn === turn).length, mcpCalls: mcpCallsOf() - mcpBefore, ...(o.mounts === "browser-app" ? { browserAndApp: pairOf().map((n, i) => n - pairBefore[i]!) } : {}), toolResult: calls.some(c => c.turn === turn && c.toolResult), ok: completed.ok, stopReason: completed.stopReason, spawned: spawnsAfter - spawnsBefore, tapSpawned: BARE ? null : tapAfter - tapBefore, stop, firstWordMs: firstWordMs === null ? null : firstWordMs - t0,
        tools: calls.filter(c => c.turn === turn).flatMap(c => c.tools), models: [...new Set(calls.filter(c => c.turn === turn).map(c => c.model))], ...(!WIN ? { sessionId } : {}), ...(windowsCold ? { windowsCold } : {}), ...(WIN ? { acquisitions } : {}) });
      await new Promise(resolve => setTimeout(resolve, o.gapMs ?? 3_000));
      if (o.afterTurn) await o.afterTurn(turn, engineChildren(), terminalChild?.pid);
      if (s.coldSetup && o.reuse === true) process.env.MURAGE_ACP_POOL = "1";
    }
    const tap = existsSync(tapLog) ? readFileSync(tapLog, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
    if (existsSync(tapLog)) copyFileSync(tapLog, join(OUT, `${TAG}-tap-${Date.now()}.jsonl`));
    // with the tap: the wrapper's own launch log must tell the same count, turn by turn, as the channel (bare, the count stands alone)
    if (!BARE) expect(turns.map(t => t.tapSpawned), "engine launches: channel count = wrapper count").toEqual(turns.map(t => t.spawned));
    // (3)(d) thresholds: a High if any read takes over 1 s or the 95th percentile is over 100 ms (the numbers go in the receipt)
    const summarize = (samples: Array<[number, number]>) => {
      const sorted = samples.map(([, ms]) => ms).sort((a, b) => a - b);
      return { calls: samples.length, maxMs: sorted.at(-1) ?? null, p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
        perTurn: Object.fromEntries([...new Set(samples.map(([n]) => n))].map(n => [n, samples.filter(([at]) => at === n).map(([, ms]) => Math.round(ms * 10) / 10)])) };
    };
    Object.assign(result, { ...(WIN ? { processList: summarize(listMs), jobList: summarize(jobListMs), jobMembers } : {}), terminalChild, unknownPaths, probes, ...(WIN && o.tool ? { nativeChildArgv: [...nativeChildArgv].filter(([turn]) => turn > 0) } : {}), lateCalls: calls.filter(c => c.turn > o.turns).length, bin: o.bin ?? BIN, spawnsAll: engineSpawns(), tapSpawnsAll: BARE ? null : tapSpawns(), platform: process.platform, bare: BARE, spawns: turns.slice(1).reduce((n, t) => n + (t.spawned as number), 0), trustTurn: turns[0], turns: turns.slice(1), tapMethods: [...new Set(tap.map((f: { method: string }) => f.method))], tapSample: tap.slice(0, 12), tapScoped: tap.filter((f: { scoped?: boolean }) => f.scoped).slice(0, 30) });
    return result;
  } catch (error) {
    if (WIN) console.info("Windows probe samples before fixture failure", JSON.stringify({ processList: listMs, jobList: jobListMs, jobMembers }));
    throw error;
  } finally {
    // The detached fixture parent and child would otherwise outlive a row whose job is never retired.
    if (o.terminalChild && existsSync(terminalScript + ".json")) {
      const left = JSON.parse(readFileSync(terminalScript + ".json", "utf8")) as { child: number; parent: number };
      for (const pid of [left.child, left.parent]) if (pidAlive(pid)) try { process.kill(pid); } catch { /* already gone */ }
    }
    restoreLists?.();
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
type TurnRow = { acquisitions?: string[]; browserAndApp?: number[]; calls: number; mcpCalls: number; toolResult: boolean; turn: number; ok: boolean; reply: string; spawned: number; firstWordMs: number | null; tools: string[]; models: string[]; stopReason: unknown; thread: string; sessionId?: string };
const rows = (r: Record<string, unknown>) => r.turns as TurnRow[];
const poolEvents = (native: { mock: { calls: unknown[][] } }, kind: string) =>
  native.mock.calls.filter(([, entry]) => (entry as { msg?: { acpPool?: unknown } })?.msg?.acpPool === kind).length;
const poolCloses = (native: { mock: { calls: unknown[][] } }, reason: string) =>
  native.mock.calls.filter(([, entry]) => {
    const msg = (entry as { msg?: { acpPool?: string; reason?: string } })?.msg;
    return msg?.acpPool === "close" && msg.reason === reason;
  }).length;
const engineAlive = (child: ChildProcess | undefined) => {
  const pid = child && cliProcessPid(child);
  return pid !== undefined && pidAlive(pid);
};

it(WIN ? "R1 Windows cold control: 10 plain turns on the real engine = 10 spawns" : "R1 kept engine: 10 plain turns on the real engine = 1 spawn", async () => {
  if (WIN) vi.stubEnv("MURAGE_TURN_TRACE", "1");
  try {
    const r = await run({ turns: 10, reuse: !WIN, windowsCold: WIN });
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

it("BA1 a browser and an app mounted: three messages on one engine, both tools answer in each", async () => {
  vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0"); // how much memory the machine has free is not what these rows are about
  try {
    const r = await run({ turns: 3, reuse: "default", mounts: "browser-app" });
    record("BA1-browser-app", r);
    expect(rows(r).map(t => [t.ok, t.browserAndApp, t.toolResult])).toEqual(rows(r).map(() => [true, [1, 1], true]));
    expect(rows(r).map(t => t.spawned), "the first message starts the engine, the others keep it").toEqual([1, 0, 0]);
  } finally { vi.unstubAllEnvs(); }
}, T);

/** Which native job each process was put in, so a test can put its own program into the engine's. */
function jobsOfProcesses() {
  const addon = loadExclusionAddon()!, assign = addon.jobAssign!, jobs = new Map<number, Parameters<typeof assign>[0]>();
  const spy = vi.spyOn(addon, "jobAssign").mockImplementation((job, pid, refusal) => { const done = assign.call(addon, job, pid, refusal); if (done) jobs.set(pid, job); return done; });
  return { has: (engine: number) => jobs.has(engine), join: (engine: number, pid: number) => assign.call(addon, jobs.get(engine)!, pid, 1), restore: () => spy.mockRestore() };
}
if (WIN) {
  it("BA2 a program the first message left running, its parent gone: the next message gets a fresh engine and the program is over before it", async () => {
    vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
    const held = jobsOfProcesses();
    let parent: ChildProcess | undefined, planted: { child: number; parent: number } | undefined, before: { alive: boolean; parentAlive: boolean } | undefined, over = false;
    try {
      const r = await run({ turns: 3, reuse: "default", mounts: "browser-app",
        beforeSecondReply: async (launcher, script) => {
          parent = spawn(process.execPath, [script, "parent", "orphan", "launcher-job"], { stdio: ["pipe", "ignore", "inherit"], windowsHide: true });
          await once(parent, "spawn");
          expect(held.join(launcher.pid!, parent.pid!), "the program's parent joined the kept engine's job").toBe(true);
          parent.stdin!.end("start");
          await expect.poll(() => existsSync(script + ".json"), { timeout: 10_000 }).toBe(true);
          planted = JSON.parse(readFileSync(script + ".json", "utf8"));
          await expect.poll(() => parent!.exitCode, { timeout: 10_000 }).toBe(0);
          before = { alive: pidAlive(planted!.child), parentAlive: pidAlive(planted!.parent) };
        },
        afterTurn: async n => { if (n === 2) over = planted !== undefined && !pidAlive(planted.child); } });
      record("BA2-left-before-park", { ...r, planted, before, over });
      expect(before, "the program runs on after its parent").toEqual({ alive: true, parentAlive: false });
      expect(over, "it ended before the next message").toBe(true);
      expect(rows(r).map(t => [t.ok, t.spawned])).toEqual([[true, 1], [true, 0], [true, 1]]);
    } finally {
      if (planted && pidAlive(planted.child)) try { process.kill(planted.child); } catch { /* already gone */ }
      parent?.kill(); held.restore(); vi.unstubAllEnvs();
    }
  }, T);

  it("BA3 the same program started after the engine was taken, while the tools are handed over: a fresh engine, and the program is over at its first model call", async () => {
    const held = jobsOfProcesses();
    vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
    vi.stubEnv("MURAGE_TURN_TRACE", "1");
    const native = vi.spyOn(nativeTrace, "appendNative");
    let script = "", engine = 0, parent: ChildProcess | undefined, planted: { child: number; parent: number } | undefined, aliveWhenTaken = false, overAtReply: boolean | undefined;
    try {
      const r = await run({ turns: 2, reuse: "default", mounts: "browser-app",
        prepared: path => { script = path; },
        afterTurn: async (n, engines) => {
          if (n !== 1) return;
          // waiting outside the engine's job until the next message has taken the engine
          parent = spawn(process.execPath, [script, "parent", "orphan", "on-file"], { stdio: "ignore", windowsHide: true });
          await once(parent, "spawn");
          engine = engines.at(-1)!.pid!;
          expect(held.has(engine), "the kept engine has its own job").toBe(true);
        },
        afterAcquire: (n, reused) => {
          if (n !== 2 || !reused) return;
          expect(held.join(engine, parent!.pid!), "the program's parent joined the kept engine's job").toBe(true);
          writeFileSync(script + ".go", "");
          for (const until = Date.now() + 10_000; !existsSync(script + ".json") && Date.now() < until;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          planted = JSON.parse(readFileSync(script + ".json", "utf8"));
          aliveWhenTaken = pidAlive(planted!.child);
        },
        beforeSecondReply: async () => { overAtReply = planted !== undefined && !pidAlive(planted.child); } });
      record("BA3-left-during-handover", { ...r, planted, aliveWhenTaken, overAtReply });
      expect(aliveWhenTaken, "it ran once the engine was taken").toBe(true);
      expect(poolEvents(native, "pre_prompt_leftover"), "found by the last look before the prompt").toBe(1);
      expect(overAtReply, "nothing of it runs at the message's first model call").toBe(true);
      expect(rows(r).map(t => [t.ok, t.browserAndApp, t.spawned])).toEqual([[true, [1, 1], 1], [true, [1, 1], 1]]);
    } finally {
      if (planted && pidAlive(planted.child)) try { process.kill(planted.child); } catch { /* already gone */ }
      parent?.kill(); native.mockRestore(); held.restore(); vi.unstubAllEnvs();
    }
  }, T);

  it("BA4 the browser and app tool processes of one message are gone before the next message takes the engine", async () => {
    vi.stubEnv("MURAGE_TURN_TRACE", "1"); vi.stubEnv("MURAGE_WARM_POOL_MIN_FREE_MB", "0");
    let log = "", first: number[] = [], left: number[] | undefined;
    try {
      const r = await run({ turns: 2, reuse: "default", mounts: "browser-app",
        prepared: (_script, mcpLog) => { log = mcpLog; },
        afterTurn: async n => { if (n === 1) first = ["browser", "app"].map(name => JSON.parse(readFileSync(`${log}.${name}.pid`, "utf8")).pid as number); },
        afterAcquire: (n, reused) => { if (n === 2 && reused) left = first.filter(pidAlive); } });
      record("BA4-tools-gone", { ...r, first, left });
      expect(first.every(pid => pid > 0)).toBe(true);
      expect(left, "tool processes of the first message still running when the engine was taken").toEqual([]);
      expect(rows(r).map(t => [t.ok, t.browserAndApp, t.spawned])).toEqual([[true, [1, 1], 1], [true, [1, 1], 0]]);
    } finally { vi.unstubAllEnvs(); }
  }, T);

  it("P15w Windows defaults to one engine for ten owner replies", async () => {
    const r = await run({ turns: 10, reuse: "default" });
    record("P15w-default", r);
    expect(rows(r).map(t => [t.ok, t.calls])).toEqual(rows(r).map(() => [true, 1]));
    expect(rows(r).map(t => t.reply)).toEqual(rows(r).map(t => `PROOF_OK_${t.turn}`));
    expect(r.unknownPaths).toEqual([]);
    expect(rows(r).map(t => t.spawned), "one launch followed by nine reused turns").toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  }, T);

  it("P15w Windows replaces a kept engine when its next tree check is unavailable", async () => {
    vi.stubEnv("MURAGE_TURN_TRACE", "1");
    const info = vi.spyOn(console, "info");
    const native = vi.spyOn(nativeTrace, "appendNative");
    const read = windowsTable.windowsProcessTable;
    const table = vi.spyOn(windowsTable, "windowsProcessTable");
    let unavailable = false;
    let staleAtAcquire = 0;
    let replacementRetired = false;
    table.mockImplementation(options => {
      if (!unavailable || options?.memory) return read(options);
      unavailable = false;
      return Promise.resolve(null);
    });
    try {
      const r = await run({
        turns: 4, reuse: "default",
        afterAcquire: (n, reused) => {
          if (n !== 3) return;
          staleAtAcquire = poolCloses(native, "frame-stale-prompt");
          if (reused) unavailable = true;
        },
        afterTurn: async (n, engines) => {
          if (n !== 3) return;
          await expect.poll(() => engineAlive(engines[1]!)).toBe(false);
          replacementRetired = poolCloses(native, "frame-stale-prompt") > staleAtAcquire;
        },
      });
      record("P15w-probe-cold", r);
      expect(rows(r).map(t => [t.ok, t.calls, t.spawned])).toEqual([[true, 1, 1], [true, 1, 0], [true, 1, 1], [true, 1, replacementRetired ? 1 : 0]]);
      expect(info.mock.calls.flat().filter(line => typeof line === "string" && line.includes("reason=process probe unavailable"))).toHaveLength(1);
      // OPUS :41017 H2: the adopted engine's pre-prompt check (core.ts reconcileReusedTree, then replaceReused) made the replacement
      expect(poolEvents(native, "pre_prompt_leftover"), "the reused engine was replaced before its prompt").toBe(1);
      expect(rows(r).map(t => t.reply)).toEqual(rows(r).map(t => `PROOF_OK_${t.turn}`));
    } finally { table.mockRestore(); info.mockRestore(); native.mockRestore(); vi.unstubAllEnvs(); }
  }, T);

  it("P15w Windows keeps mounted tools working on cold turns", async () => {
    vi.stubEnv("MURAGE_TURN_TRACE", "1");
    const r = await run({ turns: 2, reuse: "default", tool: true }).finally(() => vi.unstubAllEnvs());
    record("P15w-mounted-cold", r);
    // OPUS :41017 H1: an outside connector (here a user MCP server) is refused by the Windows guard itself on every turn
    expect(rows(r).map(t => t.acquisitions), "an outside connector keeps every Windows turn cold").toEqual(rows(r).map(() => ["true pooling=true poolable=false reason=windows-mounted"]));
    expect(rows(r).map(t => [t.ok, t.toolResult, t.spawned])).toEqual([[true, true, 1], [true, true, 1]]);
    expect(rows(r).every(t => t.mcpCalls > 0)).toBe(true);
    expect(r.nativeChildArgv, "actual Windows MCP shim and upstream parent and argv").toEqual([[1, [true, true]], [2, [true, true]]]);
  }, T);

  it("P15w Windows rejects a retained shim whose argv splits differently from its mount", async () => {
    vi.stubEnv("MURAGE_TURN_TRACE", "1");
    const native = vi.spyOn(nativeTrace, "appendNative");
    let split = false;
    try {
      const r = await run({
        turns: 3, reuse: "default", mounts: "ordinary", toolCalls: false,
        afterAcquire: (turn, reused) => { if (turn === 2 && reused) split = true; },
        afterTurn: async turn => { if (turn === 2) split = false; },
        nativeList: (list, enginePid) => !split ? list : list.map(row => {
          const argv = row.argv;
          if (row.ppid !== enginePid || !argv) return row;
          const index = argv.indexOf("--server");
          return index < 0 || !argv[index + 1] ? row : { ...row, argv: [...argv.slice(0, index), `--server ${argv[index + 1]}`] };
        }),
      });
      record("P15w-argv-split", r);
      expect(rows(r).map(t => [t.ok, t.spawned]), "the split-argv turn starts cold and the next reuses it").toEqual([[true, 1], [true, 1], [true, 0]]);
      expect(poolEvents(native, "pre_prompt_leftover"), "the kept shim failed the exact argv check").toBe(1);
    } finally { native.mockRestore(); vi.unstubAllEnvs(); }
  }, T);

  it("P15w Windows keeps one engine for each of the active bot's chats and retires both at fifteen minutes", async () => {
    const r = await run({
      turns: 8, reuse: "default",
      step: n => n >= 2 && n <= 5 ? { thread: `inactive-${n}`, botId: `inactive-${n}`, nonOwner: true }
        : n === 7 ? { thread: "same-bot" } : {},
      afterTurn: async (n, engines) => {
        if (n === 6) expect(engines.filter(engineAlive).map(cliProcessPid), "five bots, just the active owner's engine alive").toEqual([cliProcessPid(engines[1]!)]);
        if (n !== 7) return;
        const kept = [engines[1]!, engines.at(-1)!];
        expect(engines.filter(engineAlive).map(cliProcessPid), "the active bot keeps one engine in each of its two chats").toEqual(kept.map(cliProcessPid));
        expect(warmPool.idleCount()).toBe(2);
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15 * 60_000);
        try { await warmPool.tick(); } finally { clock.mockRestore(); }
        await expect.poll(() => kept.filter(engineAlive).length).toBe(0);
        expect(warmPool.idleCount()).toBe(0);
      },
    });
    record("P15w-activity", r);
    expect(rows(r).map(t => [t.ok, t.calls, t.spawned])).toEqual([
      [true, 1, 1], [true, 1, 1], [true, 1, 1], [true, 1, 1], [true, 1, 1], [true, 1, 0], [true, 1, 1], [true, 1, 1],
    ]);
  }, T);

  it("P15w Windows memory pressure closes the least recently active bot's real engine", async () => {
    try {
      const r = await run({
        turns: 4, reuse: "default",
        step: n => n >= 2 ? { thread: "other", botId: "other" } : {},
        afterTurn: async (n, engines) => {
          if (n !== 3) return;
          const live = engines.filter(engineAlive);
          expect(live.map(cliProcessPid), "two active bots have engines before pressure").toEqual([cliProcessPid(engines[1]!), cliProcessPid(engines.at(-1)!)]);
          const roots = live.map(engine => engine.pid!);
          const rss = await windowsMeasure(roots);
          const sizes = roots.map(pid => rss?.get(pid) ?? 0);
          expect(sizes.every(size => size > 0), "tasklist measures both real engine trees").toBe(true);
          vi.stubEnv("MURAGE_WARM_POOL_BUDGET_MB", String((Math.max(...sizes) + Math.min(...sizes) / 2) / 1024 ** 2));
          await warmPool.tick();
          await expect.poll(() => live.filter(engineAlive).map(cliProcessPid), { message: "pressure retires the older bot only" }).toEqual([cliProcessPid(live[1]!)]);
          // the stub is the test's pressure, not the owner's: left set, it changes the engine's env and turn 4 sees contract_changed
          // (r60 control run on 6abdf42587, :41182, failed this row at its spawn count for that reason alone)
          vi.unstubAllEnvs();
        },
      });
      record("P15w-budget", r);
      expect(rows(r).map(t => [t.ok, t.calls, t.spawned])).toEqual([[true, 1, 1], [true, 1, 1], [true, 1, 0], [true, 1, 0]]);
    } finally { vi.unstubAllEnvs(); }
  }, T);

  // DESIGN-WINWARM-1221 C1-C3 on Windows (base: 'windows-mounted' on both turns, each on its own engine): an ordinary owner chat with
  // the agents and memory tools mounted and no tool called answers its 2nd turn on the 1st turn's engine (the W0 row, natively).
  it("P15w Windows keeps an ordinary owner chat with the agents and memory tools on one engine", async () => {
    vi.stubEnv("MURAGE_TURN_TRACE", "1");
    const info = vi.spyOn(console, "info");
    const refused = () => info.mock.calls.flat().filter(line => typeof line === "string" && line === "acp pool-refused reason=windows-mounted").length;
    const perTurn: number[] = [];
    try {
      const r = await run({ turns: 2, reuse: "default", mounts: "ordinary", toolCalls: false, afterTurn: async () => { perTurn.push(refused()); } });
      record("P15w-ordinary-warm", r);
      expect(perTurn.slice(1).map((n, i) => n - perTurn[i]!), "no windows-mounted refusal on either ordinary turn").toEqual([0, 0]);
      expect(rows(r).map(t => [t.ok, t.reply, t.spawned]), "two ordinary owner turns answered on one engine").toEqual([[true, "PROOF_OK_1", 1], [true, "PROOF_OK_2", 0]]);
    } finally { info.mockRestore(); vi.unstubAllEnvs(); }
  }, T);

  for (const [kind, label] of [["linked", "background"], ["orphan", "orphaned"]] as const) {
    it(`P15w Windows closes a kept engine whose tool left a ${label} child`, async () => {
      const native = vi.spyOn(nativeTrace, "appendNative");
      let before = 0, after = 0;
      let childStoppedBeforeNext = false;
      try {
        const r = await run({ turns: 3, reuse: "default", terminalChild: kind,
          afterTurn: async (n, _engines, terminalChildPid) => {
            if (n === 1) before = poolCloses(native, "post-turn-descendant");
            if (n === 2) {
              after = poolCloses(native, "post-turn-descendant");
              childStoppedBeforeNext = terminalChildPid !== undefined && !pidAlive(terminalChildPid);
            }
          } });
        record(kind === "linked" ? "P15w-left-child" : "P15w-orphan-child", { ...r, before, after, childStoppedBeforeNext });
        expect(rows(r)[1]!.tools).toContain("run_terminal_command");
        expect(r.terminalChild, "the tool returned with a live fixture child").toMatchObject({ alive: true, parentAlive: kind === "linked" });
        expect(after - before, "the kept engine closed for the descendant before turn 3").toBe(1);
        expect(childStoppedBeforeNext, "the job close stopped the fixture child before turn 3").toBe(true);
        expect(rows(r).map(t => [t.ok, t.spawned]), "the next turn starts cold and answers").toEqual([[true, 1], [true, 0], [true, 1]]);
      } finally { native.mockRestore(); }
    }, T);

    it(`P15w Windows retires a kept engine with a ${label} launcher-job child`, async () => {
      const addon = loadExclusionAddon();
      expect(addon?.jobAssign, "the native Windows job addon is loaded").toBeTypeOf("function");
      const assign = addon!.jobAssign!;
      const jobs = new Map<number, Parameters<typeof assign>[0]>();
      const assignments = vi.spyOn(addon!, "jobAssign").mockImplementation((job, pid, refusal) => {
        const assigned = assign.call(addon, job, pid, refusal);
        if (assigned) jobs.set(pid, job);
        return assigned;
      });
      const native = vi.spyOn(nativeTrace, "appendNative");
      let parent: ChildProcess | undefined;
      let member: { child: number; parent: number } | undefined;
      let snapshot: { alive: boolean; parentAlive: boolean; inJob?: boolean } | undefined;
      let closesAtReply = 0, closesBeforeNext = 0;
      let childStoppedBeforeNext = false;
      try {
        const r = await run({
          turns: 3, reuse: "default",
          beforeSecondReply: async (launcher, script) => {
            const job = jobs.get(launcher.pid!);
            expect(job, "turn 2 has a launcher assigned to its native job").toBeDefined();
            closesAtReply = poolCloses(native, "post-turn-descendant");
            // Let Windows inherit the real launcher job before the fixture parent starts its child.
            const fixtureParent = parent = spawn(process.execPath, [script, "parent", kind, "launcher-job"], {
              stdio: ["pipe", "ignore", "inherit"], windowsHide: true,
            });
            await once(fixtureParent, "spawn");
            expect(assign.call(addon, job!, fixtureParent.pid!, 1), "fixture parent joined the actual turn job").toBe(true);
            await new Promise<void>((resolve, reject) => {
              fixtureParent.stdin.once("error", reject);
              fixtureParent.stdin.end("start", () => resolve());
            });
            const ready = script + ".json";
            await expect.poll(() => existsSync(ready), { timeout: 5_000, message: "fixture child launched" }).toBe(true);
            member = JSON.parse(readFileSync(ready, "utf8")) as { child: number; parent: number };
            expect(member.parent, "fixture parent identity").toBe(fixtureParent.pid);
            if (kind === "orphan") await expect.poll(() => fixtureParent.exitCode, { timeout: 5_000 }).toBe(0);
            snapshot = { alive: pidAlive(member.child), parentAlive: pidAlive(member.parent) };
            if (addon!.jobPids) snapshot.inJob = addon!.jobPids(job!)?.includes(member.child) ?? false;
            expect(snapshot, "fixture child is live before the real engine receives its reply").toMatchObject({
              alive: true, parentAlive: kind === "linked", ...(addon!.jobPids ? { inJob: true } : {}),
            });
          },
          afterTurn: async n => {
            if (n !== 2) return;
            closesBeforeNext = poolCloses(native, "post-turn-descendant");
            childStoppedBeforeNext = member !== undefined && !pidAlive(member.child);
          },
        });
        record(`P15w-job-${kind}`, { ...r, member, snapshot, closesAtReply, closesBeforeNext, childStoppedBeforeNext });
        expect(rows(r).map(t => [t.ok, t.calls, t.reply])).toEqual(rows(r).map(t => [true, 1, `PROOF_OK_${t.turn}`]));
        expect(closesBeforeNext - closesAtReply, "park retired the job for its member before turn 3").toBe(1);
        expect(childStoppedBeforeNext, "job retirement ended the live fixture child before turn 3").toBe(true);
        expect(rows(r).map(t => t.spawned), "turn 2 kept the engine and turn 3 started cold").toEqual([1, 0, 1]);
      } finally {
        parent?.kill();
        if (member && pidAlive(member.child)) try { process.kill(member.child); } catch { /* already gone */ }
        native.mockRestore();
        assignments.mockRestore();
      }
    }, T);
  }
}

// OPUS :41017 N1: R4-R6 are platform-independent and run in the native Windows run too.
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

if (!WIN) {
  // MAIN-RULING n4:24526: on the real 1.0.51 a mounted turn stays cold (the engine restarts the server Murage closed and
  // reports restart_failed; tool turns send tool_call_delta_chunk with no promptId), so every mounted turn spawns and the
  // tool still reaches every turn. Ledger P15s flips this row to 1 spawn on a Fuigo build without those two frames: 1.0.53 names the prompt
  // on a tool call, and since 1.0.29 the connections stay with the engine, so it has nothing to restart.
  it("R2 connectors mounted: 10 tool turns on the real engine start it once, the tool reaches every turn", async () => {
    const r = await run({ turns: 10, reuse: true, tool: true });
    record("R2", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.mcpCalls > 0), "the fixture server got a tools/call every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.toolResult), "the tool's result reached the model every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.spawned), "R2 one engine for every mounted turn").toEqual(rows(r).map((_, i) => i ? 0 : 1));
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

  // DESIGN-WINWARM-1221 W0 (B2): an ordinary owner chat (agents + memory mounted, no tool called) answers its 2nd turn on the
  // engine the 1st started. Base: the per-turn relay closes the shims at park, Fuigo restarts them on session/load and posts
  // _fuigo/mcp/server_status, which retires the parked engine, so every turn spawns ([1,1], :41190). The second row parks
  // the engine for 60 s first (FABLE :43339 NOTE 1): an engine line to a parked shim must not retire it either.
  for (const [label, gapMs] of [["back to back", 3_000], ["after 60 s parked", 60_000]] as const) {
    it(`W0 ordinary owner chat on the real engine, ${label}: turn 2 reuses turn 1's engine`, async () => {
      const r = await run({ turns: 2, reuse: "default", mounts: "ordinary", toolCalls: false, gapMs });
      record(`W0-${gapMs}`, r);
      expect(rows(r).map(t => [t.ok, t.reply]), "W0 both turns answered in text").toEqual([[true, "PROOF_OK_1"], [true, "PROOF_OK_2"]]);
      expect(rows(r).map(t => t.tools.some(name => /agents|use_tool/.test(name))), "W0 the agents tools were mounted on both turns").toEqual([true, true]);
      expect(rows(r).map(t => t.mcpCalls), "W0 no tool was called").toEqual([0, 0]);
      expect(rows(r).map(t => t.spawned), "W0 turn 2 runs on turn 1's engine").toEqual([1, 0]);
    }, T);
  }

  // DESIGN-WINWARM-1221 W7 (MAIN-RULING r247 item 2): up to 1.0.52 a tool call reaching a kept shim sent a tool_call frame with no promptId,
  // so the engine was retired and the next turn started cold. 1.0.53 names the prompt, so the engine is kept: 0 starts after the tool turn.
  it("W7 a tool call on the reused real engine keeps it for the next turn", async () => {
    const r = await run({ turns: 3, reuse: "default", mounts: "ordinary", toolCalls: turn => turn === 2 });
    record("W7", r);
    expect(rows(r).slice(0, 2).map(t => t.spawned), "W7 the tool turn reused the engine").toEqual([1, 0]);
    expect(rows(r).map(t => [t.ok, t.toolResult]), "W7 every turn answered and turn 2 used its tool result").toEqual([[true, false], [true, true], [true, false]]);
    expect(rows(r)[2]?.spawned, "W7 the turn after a tool call reuses the engine").toBe(0);
  }, T);

  // DECIDED P15s (:25679) on the shipped default (FABLE :35201 NOTE, :35309 (b)): with warm reuse ON by default the decided-owner
  // mounted path is reachable without any env: one engine serves the turns and the tool still reaches every turn.
  it("R2d shipped default: 10 mounted tool turns on the real engine, nothing written, no env, start it once", async () => {
    const r = await run({ turns: 10, reuse: "default", tool: true });
    record("R2d", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.mcpCalls > 0), "R2d the fixture server got a tools/call every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.toolResult), "R2d the tool's result reached the model every turn").toEqual(rows(r).map(() => true));
    expect(rows(r).map(t => t.spawned), "R2d one engine for every mounted turn on the shipped default").toEqual(rows(r).map((_, i) => i ? 0 : 1));
  }, T);

  it("R3 one wrong frame (unlisted method, no promptId) on turn 3 closes the process: turn 4 spawns", async () => {
    expect(BARE, "R3 injects its wrong frame through the POSIX frame tap; Windows launches only the checked fuigo.exe").toBe(false);
    const r = await run({ turns: 5, reuse: true, injectAt: 4 });
    record("R3", r);
    expect(rows(r).every(t => t.ok)).toBe(true);
    expect(rows(r).map(t => t.spawned), "spawn per turn").toEqual([1, 0, 0, 1, 0]);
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
