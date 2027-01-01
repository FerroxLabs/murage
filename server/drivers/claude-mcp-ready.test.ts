import { TurnSubmissionBoundary } from "../turn-dispatch-guard.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// A Claude turn never starts without the MCP servers it needs. Claude Code
// connects servers in the background and sends the prompt without one still
// pending (rig, 2.1.280 and 2.1.296), so the driver asks the CLI (`mcp_status`)
// before it writes the prompt, reconnects a required server once, and tells
// the bot plainly when one is still missing. Run against the fake CLI's MCP
// simulation (server/testing/fake-claude-cli.ts, FAKE_CLAUDE_MCP_READY_MS).
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ClaudeDriver, claudeMcpStartupEnv, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import { mountNeverConnectedLine, mountStoppedLine } from "./stop-copy.ts";
import { REPLY_MEMORY_CHECK_FAILED } from "../../shared/memory-reply-copy.ts";
import { CliMountRelay } from "./cli-mount-relay.ts";
import { toolsMayBeLoadingNotice } from "./mcp-readiness.ts";
import { windowsPerfBudget } from "../testing/windows-hosted.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";

import { setWarmS2rSource } from "./warm-s2r-flag.ts";
// S04: mounted reuse is the warm.s2r flag (MAIN flips it); these suites exercise the reuse path, so it is ON here.
setWarmS2rSource(() => ({ warmS2r: true }));
// These kept-process controls use the exact scripted CLI receipt, including
// the final synchronous identity check; native admission stays production code.
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const IDLE_MCP = fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url));
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const ENV_KEYS = ["FAKE_CLAUDE_DUMP", "FAKE_CLAUDE_CONTROL_LOG", "FAKE_CLAUDE_MCP_READY_MS", "FAKE_CLAUDE_MCP_RECONNECT_MS",
  "FAKE_CLAUDE_MCP_KILL_FILE", "FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED", "FAKE_CLAUDE_MCP_STATUS", "FAKE_CLAUDE_DUMP_EACH_TURN",
  "MURAGE_MCP_REQUIRED_WAIT_MS", "MURAGE_MCP_RECONNECT_WAIT_MS", "MURAGE_MCP_OPTIONAL_WAIT_MS", "MURAGE_MCP_RECOVERY_MS"] as const;

const composio = { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_BOT_ID: "dax" } };
/** The same mount with its per-turn token, which travels in the credential file. */
const composioWithToken = () => ({ ...composio, env: { ...composio.env, MURAGE_CONNECTORS_TOKEN: `tok-${Math.random().toString(36).slice(2)}` } });
const browser = { command: process.execPath, args: [IDLE_MCP], env: {} };


/** The server's own wiring of one logical turn's submission boundary (server/index.ts), so a driver test goes through the real boundary. */
function wiredBoundary(instance: ProviderInstance, validate: () => void = () => {}) {
  const boundary = new TurnSubmissionBoundary();
  const withdraws = vi.fn();
  boundary.onNotWritten(withdraws);
  boundary.started(instance.adapter.capabilities.fencedWrites);
  return {
    boundary, withdraws,
    input: {
      beforeSubmit: () => boundary.beforeSubmit(validate),
      notWritten: () => boundary.notWritten(),
      attemptWritten: (id: number | void) => boundary.attemptWritten(id),
      attemptUncertain: (id: number | void) => boundary.attemptUncertain(id),
      attemptNotWritten: (id: number | void) => boundary.attemptNotWritten(id),
    },
  };
}

describe("Claude turns wait for their required MCP servers", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let dump: string;
  let controlLog: string;

  beforeEach(async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-claude-mcp-ready-"));
    dump = join(scratch, "dump.json");
    controlLog = join(scratch, "control.log");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_CONTROL_LOG = controlLog;
    instance = await ClaudeDriver.create({
      instanceId: "claude-mcp-ready",
      displayName: "Claude",
      environment: { FAKE_CLAUDE_MCP_BASELINE_MS: "2000" },
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" },
    });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    vi.unstubAllEnvs();
    resetClaudeVersionGate();
    resetClaudeMcpReadinessForTests();
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  type ControlLine = { at: number; request?: { subtype: string; serverName?: string }; reconnected?: string; unauthorized?: boolean };
  const allControls = (): ControlLine[] => existsSync(controlLog)
    ? readFileSync(controlLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as ControlLine)
    : [];
  const controls = () => allControls().filter((c): c is ControlLine & { request: { subtype: string; serverName?: string } } => !!c.request);
  const seen = () => JSON.parse(readFileSync(dump, "utf8")) as { prompt: { message: { content: string } }; env: Record<string, string>; mcpAtPrompt: Record<string, string>; promptAtMs: number; promptWallMs: number; credFile: { path: string | null; content: unknown } };
  const completed = (turnId: string) => recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 60_000) as Promise<Extract<RuntimeEvent, { type: "turn.completed" }>>;

  // Adapter implementation owner: MurageMain; recall boundary qualification: recall-s1s2k.
  it('K-S1-S2: preparation precedes exactly one durable release for each cold or kept prompt',async()=>{
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const order:string[]=[];
    for(let n=0;n<3;n++){
      let pending=false;
      const boundary=new TurnSubmissionBoundary();
      boundary.setPersistenceGate({process:()=>{},invocation:fenced=>{expect(fenced).toBe(true);},write:()=>{expect(pending).toBe(false);pending=true;order.push(`release:${n}`);}});
      boundary.started(true);
      const validate=()=>{expect(pending,'ordinary preparation cannot consume own pending').toBe(false);order.push(`validate:${n}`);};
      const start=await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:'checkpoint-order',text:`prompt-${n}`,integrations:{composio},
        beforePrepare:()=>{order.push(`prepare:${n}`);boundary.beforePrepare(validate);},
        prepareSubmit:check=>boundary.prepare(check),beforeSubmit:()=>boundary.beforeSubmit(validate),
        attemptWritten:id=>{expect(boundary.attemptWritten(id)).toBe(true);order.push(`written:${n}`);},
      }).then(result=>({result,error:undefined}),error=>({result:undefined,error}));
      expect(start.error,'K-S1-S2 prompt release follows ordinary preparation').toBeUndefined();
      const turnId=start.result!.turnId;
      expect(await completed(turnId)).toMatchObject({ok:true});
      expect(seen().prompt.message.content).toContain(`prompt-${n}`);
      expect(order.filter(x=>x===`release:${n}`)).toHaveLength(1);
      expect(order.filter(x=>x===`written:${n}`)).toHaveLength(1);
      expect(order.indexOf(`prepare:${n}`)).toBeLessThan(order.indexOf(`release:${n}`));
      expect(order.indexOf(`release:${n}`)).toBeLessThan(order.indexOf(`written:${n}`));
    }
  },60_000);

  it('K-S1-durable-release: the real send-store release commits before entering the native writer transaction',async()=>{
    const {consumingFixture}=await import('../testing/consuming-fixture.ts');
    const {fixtureBoundTurn}=await import('../testing/mcp-admission-fixture.ts');
    const {fencedTurnInput}=await import('./engine-input.ts');
    const {buildPrompt,promptPart,noneRef}=await import('../memory/prompt-parts.ts');
    const {checkedOpenTurns}=await import('../memory/lineage-write.ts');
    const {SendAttemptStore,initializeSendAttempts}=await import('../send-attempt-state.ts');
    const {DatabaseSync}=await import('node:sqlite');
    const f=consumingFixture({audience:null},{empty:true,threadId:'durable-prompt'}),db=f.f.db;
    initializeSendAttempts(db);
    const store=new SendAttemptStore(db),row=store.create({ownerId:'owner',botId:'reader',threadId:'durable-prompt',sendId:'durable-send',fingerprint:'fixture'});
    const key=store.bind([row.attemptId],{generation:f.binding.identity.dispatchGeneration,providerInstanceId:'verification'})[0]!;
    const path=String(db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')!.file);
    const observer=new DatabaseSync(path,{readOnly:true}),inside:boolean[]=[],visible:unknown[]=[];
    try {
      const input=fencedTurnInput({cwd:fixtureBotFolder(),threadId:'durable-prompt',releaseBinding:f.binding,
        prompt:buildPrompt(f.turn,[promptPart('Durable prompt.',[noneRef('owner-turn')])]),beforePrepare:()=>{},
        beforeSubmit:()=>{inside.push(db.isTransaction);const revision=store.releaseWrite(key,store.byId(row.attemptId)!.revision,1);
          visible.push(observer.prepare('SELECT delivery FROM send_attempts WHERE attempt_id=?').get(row.attemptId)?.delivery);return revision;}},
        {db,retained:f.turn,reader:checkedOpenTurns(f.turn)[0]!.reader!});
      const {turnId}=await instance.adapter.sendTurn(fixtureBoundTurn(input));
      expect(await completed(turnId)).toMatchObject({ok:true});
      expect(inside,'release starts outside the byte-fence transaction').toEqual([false]);
      expect(visible,'a separate SQLite connection sees the committed release before native bytes').toEqual(['uncertain']);
      expect(store.byId(row.attemptId)?.delivery).toBe('uncertain');
    } finally {await instance.dispose();observer.close();f.close();}
  },30_000);

  it('K-NATIVE-final: a final writer refusal emits no prompt bytes and preserves the committed release',async()=>{
    const final=vi.fn(()=>{throw new Error('MEMORY_CONTEXT_REVOKED');});
    const submission=vi.fn();
    const {turnId}=await instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:'final-authority',text:'withheld prompt',integrations:{composio},
      beforePrepare:()=>{},beforeSubmit:submission,fencedWrite:final});
    expect(await completed(turnId)).toMatchObject({ok:false});
    expect(final).toHaveBeenCalledTimes(1);
    // MAIN RULING recall-k: a committed release is conservative even if the
    // final native sink refuses; it cannot be erased or fabricated as unwritten.
    expect(submission).toHaveBeenCalledTimes(1);
    expect(existsSync(dump)).toBe(false);
  },30_000);

  it('K-NATIVE-steer-order: native init during MCP readiness cannot release steer before prompt',async()=>{
    vi.stubEnv('FAKE_CLAUDE_INIT_AT_START','1');
    vi.stubEnv('FAKE_CLAUDE_DUMP_LOG',join(scratch,'prompt-order.jsonl'));
    vi.stubEnv('FAKE_CLAUDE_INPUT_LOG',join(scratch,'native-input.jsonl'));
    process.env.FAKE_CLAUDE_MCP_READY_MS=JSON.stringify({murage_connectors:1500});
    const prompt=instance.adapter.sendTurn({cwd:fixtureBotFolder(),threadId:'prompt-order',text:'first prompt',integrations:{composio},beforePrepare:()=>{},beforeSubmit:()=>{}});
    await recorder.until(e=>e.type==='session.started',20_000);
    const steer=instance.adapter.steer!('prompt-order','second steer',()=>{});
    const {turnId}=await prompt;
    expect(await steer).toBe(true);
    expect(await completed(turnId)).toMatchObject({ok:true});
    // MAIN RULING recall-k: the contract is native byte order. The fake's
    // delayed model scheduler can process its queued turns in another order.
    const rows=readFileSync(join(scratch,'native-input.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.type==='user');
    expect(rows[0].message.content).toContain('first prompt');
    expect(rows[1].message.content).toContain('second steer');
    // The prompt acknowledgement, rather than init or elapsed time, opens steering.
    vi.unstubAllEnvs();
  },60_000);

  it("holds the turn until slow connected apps (8 s) connect, then runs with their tools", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 8_000 });
    const started = Date.now();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-slow-apps", text: "Founders sweep", integrations: { composio } });
    const done = await completed(turnId);
    expect(done).toMatchObject({ ok: true });
    expect(done.toolsUnavailable).toBeUndefined();
    const dumped = seen();
    expect(dumped.mcpAtPrompt.murage_connectors).toBe("connected");
    expect(dumped.promptAtMs).toBeGreaterThanOrEqual(8_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(8_000);
    expect(dumped.prompt.message.content).not.toContain("[Murage:");
    expect(controls().some((c) => c.request.subtype === "mcp_reconnect")).toBe(false);
    // The wait explains itself.
    const chip = recorder.events.find((e) => e.type === "item.started" && (e as { itemId?: string }).itemId === `mcp-wait-${turnId}`);
    expect(chip).toMatchObject({ title: "Loading connected apps" });
    // The CLI's own hold is off and its connect timeout is the reconnect bound.
    expect(dumped.env).toMatchObject(claudeMcpStartupEnv());
  }, 60_000);

  it.each([["", false], [" (failed from the first status)", true]] as const)("finishes the reply with one plain notice when connected apps cannot connect within the recovery deadline%s", async (_name, failedAtOnce) => {
    // MAIN 11:08Z permits retiring a tool transport for either audience. The same single reconnect and recovery deadline still apply.
    if (failedAtOnce) {
      const killFile = join(scratch, "kill");
      process.env.FAKE_CLAUDE_MCP_KILL_FILE = killFile;
      writeFileSync(killFile, "murage_connectors");
    }
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: -1 });
    process.env.FAKE_CLAUDE_MCP_RECONNECT_MS = JSON.stringify({ murage_connectors: -1 });
    process.env.MURAGE_MCP_REQUIRED_WAIT_MS = "1500";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "1000";
    process.env.MURAGE_MCP_RECOVERY_MS = "3000";
    const logged: string[] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((line: unknown) => { if (typeof line === "string") logged.push(line); });
    const started = Date.now();
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-never-apps", text: "Founders sweep", integrations: { composio } });
      const done = await completed(turnId);
      expect(done).toMatchObject({ ok: true });
      expect(recorder.events.filter(e => e.turnId === turnId && e.type === "runtime.error")).toEqual([]);
      expect(recorder.events.filter(e => e.turnId === turnId && e.type === "item.started" && e.itemType === "tool" && e.toolKind === "notice"))
        .toEqual([expect.objectContaining({ title: "Murage couldn't use the connected apps for this reply." })]);
      const dumped = seen();
      expect(dumped.prompt.message.content).toContain("Founders sweep");
      expect(dumped.mcpAtPrompt.murage_connectors).toBe("failed");
      expect(logged).toContainEqual(expect.stringMatching(/^claude mcp gate thread=t-never-apps .* reconnected=murage_connectors /));
    } finally { spy.mockRestore(); }
    const reconnects = controls().filter((c) => c.request.subtype === "mcp_reconnect");
    expect(reconnects.map((c) => c.request.serverName)).toEqual(["murage_connectors"]);
    // Never longer than the one recovery deadline (plus process start and slack).
    expect(Date.now() - started).toBeLessThan(3_000 + 6_000);
  }, 60_000);

  it.each(["together", "staggered"])("four overlapping routines recover their late tools before each sends its only prompt (%s)", async start => {
    const release = join(scratch, "release");
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_REPLY_GATE", release);
    const history = join(scratch, "starts.jsonl");
    vi.stubEnv("FAKE_CLAUDE_DUMP_HISTORY", history);
    vi.stubEnv("FAKE_CLAUDE_DUMP_EACH_TURN", "1");
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "2000");
    const names = ["murage_connectors", "agents", "murage-memory", "muragebox"];
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify(Object.fromEntries(names.map(name => [name, 3000]))));
    const launch = (n: number) => instance.adapter.sendTurn({
      cwd: fixtureBotFolder(), threadId: `routine-${n}`, text: `Build ${n}`, background: true, usageFeature: "routine",
      integrations: { composio, agents: browser, memory: browser },
    });
    const starts = [];
    for (let n = 1; n <= 4; n++) {
      const sent = launch(n);
      starts.push(sent);
      if (start === "staggered") await sent;
    }
    const turns = await Promise.all(starts);
    expect(recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(0);
    writeFileSync(release, "");
    const results = await Promise.all(turns.map(t => completed(t.turnId)));
    const prompts = readFileSync(history, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(prompts).toHaveLength(4);
    expect(results.map(done => ({ ok: done.ok, missing: done.toolsUnavailable }))).toEqual(Array(4).fill({ ok: true, missing: undefined }));
    for (const prompt of prompts) {
      expect(prompt.mcpAtPrompt).toMatchObject(Object.fromEntries(names.map(name => [name, "connected"])));
      expect(prompt.prompt.message.content).not.toContain("did not finish loading");
    }
  }, 60_000);

  it("sends a cold prompt once when the first status omits the approvals broker", async () => {
    const history = join(scratch, "prompts.jsonl");
    vi.stubEnv("FAKE_CLAUDE_DUMP_HISTORY", history);
    vi.stubEnv("FAKE_CLAUDE_DUMP_EACH_TURN", "1");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", "{}");
    vi.stubEnv("FAKE_CLAUDE_MCP_CATALOG_ONLY", "1");
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "omit-broker-once");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "cold", text: "Build",
      noLimits: true, integrations: { agents: browser } });
    const done = await completed(turnId);
    const prompts = existsSync(history) ? readFileSync(history, "utf8").trim().split("\n") : [];
    expect([done.ok, controls().filter(c => c.request.subtype === "mcp_status").length, prompts.length]).toEqual([true, 2, 1]);
    expect(JSON.parse(prompts[0]!).mcpAtPrompt.muragebox).toBe("connected");
    expect(controls().some(c => c.request.subtype === "mcp_reconnect")).toBe(false);
  });

  it.each([["chat", 1400], ["routine", 3200]] as const)("delivers late approvals to a %s before the first step", async (kind, ready) => {
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "500");
    vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "2400");
    vi.stubEnv("MURAGE_MCP_BOUND_STARTING_WAIT_MS", "5000");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: ready }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: kind, text: "Build",
      noLimits: true, ...(kind === "routine" ? { background: true, usageFeature: "routine" as const } : {}), integrations: { agents: browser } });
    const done = await completed(turnId);
    expect({ ok: done.ok, broker: existsSync(dump) && seen().mcpAtPrompt.muragebox }).toEqual({ ok: true, broker: "connected" });
    expect(seen().prompt.message.content).toContain("The approvals connection is ready");
    expect(done.toolsUnavailable).toBeUndefined();
    expect(recorder.events.some(e => e.turnId === turnId && e.type === "item.started" && e.title?.includes("couldn't use the approvals"))).toBe(false);
  });

  it("keeps a confirmed connector when routine approvals outlast recovery", async () => {
    const killFile = join(scratch, "kill");
    writeFileSync(killFile, "murage_connectors");
    vi.stubEnv("FAKE_CLAUDE_MCP_KILL_FILE", killFile);
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "500");
    vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "2400");
    vi.stubEnv("MURAGE_MCP_BOUND_STARTING_WAIT_MS", "5000");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: 3200 }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "reconnected", text: "Build",
      noLimits: true, background: true, usageFeature: "routine", integrations: { composio } });
    const done = await completed(turnId);
    expect(done.ok).toBe(true);
    expect(allControls().some(c => c.reconnected === "murage_connectors")).toBe(true);
    const { mcpAtPrompt, prompt } = seen();
    expect(mcpAtPrompt).toMatchObject({ murage_connectors: "connected", muragebox: "connected" });
    expect(prompt.message.content).toContain("The approvals connection is ready");
    expect({
      promptWarning: prompt.message.content.includes("connected apps"),
      notices: recorder.events.filter(e => e.turnId === turnId && e.type === "item.started" && e.itemType === "tool" && e.toolKind === "notice"),
      missing: done.toolsUnavailable,
    }).toEqual({ promptWarning: false, notices: [], missing: undefined });
  });

  it("holds a No limits routine back when the approvals broker never becomes ready", async () => {
    vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "2000");
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "500");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: -1 }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "broker", text: "Build",
      noLimits: true, background: true, usageFeature: "routine", integrations: { agents: browser } });
    const done = await completed(turnId);
    const notices = recorder.events.filter(e => e.type === "item.started" && e.title?.includes("couldn't use the approvals"));
    expect({ ok: done.ok, sent: existsSync(dump), notices }).toEqual({ ok: false, sent: false, notices: [] });
    expect(done.stopReason).toBe("mcp_unavailable");
    expect(recorder.events.find(e => e.type === "runtime.error")).toMatchObject({ message: expect.stringMatching(/approvals/i) });
  });

  it("finishes a routine without a skipped approvals line when the broker catches up", async () => {
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "500");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: 900 }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "recovered", text: "Build",
      noLimits: true, background: true, usageFeature: "routine", integrations: { agents: browser } });
    expect(await completed(turnId)).toMatchObject({ ok: true });
    expect(seen().mcpAtPrompt.muragebox).toBe("connected");
    expect(recorder.events.some(e => e.type === "item.started" && e.title?.includes("couldn't use the approvals"))).toBe(false);
  });

  it("a lasting outage ends startup after one retry and cannot replay a partial reply", async () => {
    const input = join(scratch, "received.jsonl");
    vi.stubEnv("FAKE_CLAUDE_INPUT_LOG", input);
    vi.stubEnv("FAKE_CLAUDE_REPLIES", JSON.stringify(["Not done: I built it but could not contact the team."]));
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "500");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ agents: -1 }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "lasting", text: "Build and send",
      background: true, usageFeature: "routine", integrations: { agents: browser } });
    const done = await completed(turnId);
    const frames = readFileSync(input, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(frames.filter(frame => frame.type === "user")).toHaveLength(1);
    const times = controls().filter(c => c.request.subtype === "mcp_status").map(c => c.at);
    expect(times.filter((at, i) => i && at - times[i - 1] >= 900)).toHaveLength(1);
    expect(done).toMatchObject({ ok: true, toolsUnavailable: ["messaging other bots"] });
  }, 60_000);

  it("a routine retries a silent first status request only once", async () => {
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "silent");
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "silent-start", text: "Build",
      background: true, usageFeature: "routine", integrations: { agents: browser } });
    expect(await completed(turnId)).toMatchObject({ ok: true, mcpReadiness: "unknown" });
    expect(controls().filter(c => c.request.subtype === "mcp_status")).toHaveLength(2);
  }, 60_000);

  it("Stop during routine startup prevents any prompt", async () => {
    const input = join(scratch, "received.jsonl");
    vi.stubEnv("FAKE_CLAUDE_INPUT_LOG", input);
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "2000");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ agents: -1 }));
    const threadId = "stop-startup";
    const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "Send",
      background: true, usageFeature: "routine", integrations: { agents: browser } });
    await recorder.until(e => e.type === "item.started" && e.itemType === "tool" && e.title?.startsWith("Loading ") === true);
    await instance.adapter.interruptTurn(threadId);
    expect(await completed((await sent).turnId)).toMatchObject({ stopReason: "cancelled" });
    expect(readFileSync(input, "utf8").trim().split("\n").some(line => JSON.parse(line).type === "user")).toBe(false);
  }, 60_000);

  it("a chat names missing bot messaging even when its relay socket stays open", async () => {
    vi.stubEnv("MURAGE_MCP_REQUIRED_WAIT_MS", "1500");
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ agents: -1 }));
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "chat-late", text: "Ask the team", integrations: { agents: browser } });
    expect(await completed(turnId)).toMatchObject({ ok: true, toolsUnavailable: ["messaging other bots"] });
    expect(seen().prompt.message.content).toContain("messaging other bots");
    expect(recorder.events.filter(e => e.turnId === turnId && e.type === "item.started" && e.itemType === "tool" && e.toolKind === "notice"))
      .toEqual([expect.objectContaining({ title: "Murage couldn't use the messaging other bots for this reply." })]);
  }, 60_000);

  // 1.0.26 L3 (MAIN-RULING n4:13396): no per-thread backoff. A required server that failed on the thread's last turn is waited
  // for again on the next one, well inside the deleted 60 s window: once its backend is back, that turn has the tools.
  it("W2-L3: the next turn after a failed connect waits for the server again and runs with its tools", async () => {
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: -1 });
    process.env.FAKE_CLAUDE_MCP_RECONNECT_MS = JSON.stringify({ murage_connectors: -1 });
    process.env.MURAGE_MCP_REQUIRED_WAIT_MS = "4000";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "3000";
    process.env.MURAGE_MCP_RECOVERY_MS = "5000";
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-l3-again", text: "first", integrations: { composio } });
    expect(await completed(first.turnId)).toMatchObject({ ok: true, toolsUnavailable: ["connected apps"] });
    // The backend is back: the server now connects 2.5 s after the CLI starts. The fake CLI fixes that at spawn, so the next turn
    // runs on a new driver instance (a new CLI); what the driver remembers per thread lives in the module and stays.
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 2500 });
    delete process.env.FAKE_CLAUDE_MCP_RECONNECT_MS;
    recorder.stop();
    await instance.dispose();
    instance = await ClaudeDriver.create({ instanceId: "claude-mcp-ready", displayName: "Claude", environment: { FAKE_CLAUDE_MCP_BASELINE_MS: "2000" },
      enabled: true, config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" } });
    bindFixtureAdapter(instance.adapter);
    recorder = recordEvents(instance.adapter);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-l3-again", text: "second", integrations: { composio } });
    const done = await completed(second.turnId);
    expect(done.toolsUnavailable).toBeUndefined();
    expect(seen().mcpAtPrompt.murage_connectors).toBe("connected");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.filter(e => e.turnId === second.turnId && e.type === "item.started" && e.itemType === "tool" && e.toolKind === "notice")).toEqual([]);
  }, 60_000);

  // 1.0.20 item 5 (owner's card, 11-19): a relay that the memory fence sealed (no app failed) read "a connected app this bot needs
  // did not connect". The real relay is sealed the way the fence seals it, right after the CLI starts and before any prompt.
  const sealAtAttach = (sealArgs: () => [unknown?, unknown?]) => {
    const attach = CliMountRelay.prototype.attach;
    return vi.spyOn(CliMountRelay.prototype, "attach").mockImplementationOnce(function (this: CliMountRelay, ...args: Parameters<typeof attach>) {
      attach.apply(this, args); this.seal(...sealArgs());
    });
  };
  const errorsOf = (turnId: string) => recorder.events.filter((e) => e.turnId === turnId && e.type === "runtime.error") as Array<Extract<RuntimeEvent, { type: "runtime.error" }> & { details?: string }>;
  it("a terminal native mount failure still includes the cause code in Technical details", async () => {
    const error = Object.assign(new Error("closed"), { code: "MCP_TRANSPORT_CLOSED" });
    const spy = sealAtAttach(() => [error]);
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-native-mount-failed", text: "Founders sweep", integrations: { composio } });
      expect(await completed(turnId)).toMatchObject({ ok: false });
      const errors = errorsOf(turnId);
      expect(errors.map(e => e.message)).toEqual([mountNeverConnectedLine("Claude")]);
      expect(errors[0]!.details).toBe(`${mountNeverConnectedLine("Claude")}\nCause code: MCP_TRANSPORT_CLOSED`);
      expect(existsSync(dump)).toBe(false);
    } finally { spy.mockRestore(); }
  }, 60_000);
  it("a relay sealed by the memory fence says memory, never a connected app, and Technical details carries the fence code", async () => {
    const refusal = Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED", fence: { state: "checking", reason: "not-built" } });
    const spy = sealAtAttach(() => [undefined, refusal]);
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fence-apps", text: "Founders sweep", integrations: { composio } });
      expect(await completed(turnId)).toMatchObject({ ok: false });
      const errors = errorsOf(turnId);
      expect(errors.map((e) => e.message)).toEqual(["Claude stopped because this conversation's memory was not ready yet, so Murage held your message back. Nothing was sent. Send your message again in a moment."]);
      expect(errors[0]!.message).not.toMatch(/connected app|did not connect/i);
      expect(errors[0]!.details).toBe(`${errors[0]!.message}\nCause code: memory-fence:not-built`);
      expect(existsSync(dump)).toBe(false);
    } finally { spy.mockRestore(); }
  }, 60_000);
  // Row 66 W1a: only an owner's foreground turn gets the compact memory-check line (and the chat's Retry); a background turn and a
  // non-owner audience keep the train line. Same real relay seal as above, driven through the real driver dispatch.
  const fenceTrainLine = mountStoppedLine("Claude", { kind: "memory", code: "memory-fence:not-built" });
  for (const [name, extra, expected] of [
    ["owner foreground", { warmIdentity: { botId: "fixture-bot", audience: "owner" } }, REPLY_MEMORY_CHECK_FAILED],
    ["owner background", { warmIdentity: { botId: "fixture-bot", audience: "owner" }, background: true }, fenceTrainLine],
    ["non-owner audience", { warmIdentity: { botId: "fixture-bot", audience: "non-owner" } }, fenceTrainLine],
  ] as const) it(`a fence-sealed relay on an ${name} turn ends with ${expected === REPLY_MEMORY_CHECK_FAILED ? "the compact memory-check line" : "the train memory line"}`, async () => {
    const refusal = Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED", fence: { state: "checking", reason: "not-built" } });
    const spy = sealAtAttach(() => [undefined, refusal]);
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-fence-${name.replace(/ /g, "-")}`, text: "Founders sweep", integrations: { composio }, ...extra } as Parameters<typeof instance.adapter.sendTurn>[0]);
      expect(await completed(turnId)).toMatchObject({ ok: false });
      const errors = errorsOf(turnId);
      expect(errors.map((e) => e.message)).toEqual([expected]);
      expect(errors[0]!.details).toBe(`${expected}\nCause code: memory-fence:not-built`);
      expect(existsSync(dump)).toBe(false);
    } finally { spy.mockRestore(); }
  }, 60_000);
  it("a bare relay seal with no app failure never blames a connected app", async () => {
    const spy = sealAtAttach(() => []);
    try {
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bare-seal", text: "Founders sweep", integrations: { composio } });
      expect(await completed(turnId)).toMatchObject({ ok: false });
      const errors = errorsOf(turnId);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).not.toMatch(/connected app|did not connect/i);
      expect(errors[0]!.details).toMatch(/\nCause code: mount-relay-sealed$/);
      expect(existsSync(dump)).toBe(false);
    } finally { spy.mockRestore(); }
  }, 60_000);

  // 1.0.24 warmmcprace (FRICTION-1025 P7 / F38: tools that are not ready never hold the reply; a missing one is named once).
  // REPLACES "does not hold a turn past the short budget for a slow optional server", which allowed a 3 s hold (MCP_OPTIONAL_WAIT_MS
  // + 1.5 s) and asserted that the bot was told nothing. The optional wait and its env knob are deleted, so the bound is now the
  // required server's own start (200 ms here) and the bot hears once which tools were still loading.
  /** The one line the bot gets for optional tools still connecting (toolsStillLoadingNotice), spelled out so this file runs unchanged on the base sha. */
  const LOADING_LINE = "[Murage: the tools for browser were still loading when this turn started.";
  // 1.0.26 G04m (MAIN r141(4)): the cold required-MCP wait asked the CLI only every 250 ms while a required server was
  // pending, so the prompt went out up to 250 ms after it connected. It asks every 50 ms now (the bounds are unchanged),
  // and the prompt still never reaches the CLI before the server is connected.
  it("G04m-POLL: a cold turn asks again within 100 ms while a required server is pending, and never prompts before it connects", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 1_500 });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-g04m-poll", text: "hi", integrations: { composio } });
    const done = await completed(turnId);
    expect(done).toMatchObject({ ok: true });
    const dumped = seen();
    expect(dumped.mcpAtPrompt.murage_connectors).toBe("connected");
    expect(dumped.promptAtMs).toBeGreaterThanOrEqual(1_500);
    // Status asks sent while the mount was still pending (the fake reports it connected from 1 500 ms on).
    const asks = controls().filter((c) => c.request.subtype === "mcp_status").map((c) => c.at);
    const pendingAsks = asks.filter((at) => at < 1_500);
    expect(pendingAsks.length).toBeGreaterThanOrEqual(2);
    const gaps = pendingAsks.slice(1).map((at, i) => at - pendingAsks[i]);
    expect(Math.max(...gaps)).toBeLessThan(100);
  }, 60_000);

  /** Far below the 3 s the deleted wait held every such turn, with room for a busy box. */
  const NOT_HELD_MS = 2_000;
  const optionalRows: Array<{ row: string; env?: string; readyMs: Record<string, number> }> = [
    { row: "a slow optional server next to a required one", readyMs: { murage_connectors: 200, browser: 20_000 } },
    { row: "an optional server that never connects", readyMs: { murage_connectors: 200, browser: -1 } },
    { row: "the old MURAGE_MCP_OPTIONAL_WAIT_MS knob set to 4 s (no longer read)", env: "4000", readyMs: { murage_connectors: 200, browser: 20_000 } },
  ];
  it.each(optionalRows)("W-NOHOLD: the prompt is not held for an optional server still connecting: $row", async ({ env, readyMs }) => {
    if (env) process.env.MURAGE_MCP_OPTIONAL_WAIT_MS = env;
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify(readyMs);
    // Its own driver, without this suite's FAKE_CLAUDE_MCP_BASELINE_MS (the scripted CLI then plays a first prompt no sooner than
    // 2 s after its servers start, which would hide the hold): promptAtMs is when the driver's prompt reached the CLI.
    const cold = await ClaudeDriver.create({ instanceId: "claude-mcp-nohold", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "bypassPermissions" } });
    bindFixtureAdapter(cold.adapter);
    const events = recordEvents(cold.adapter);
    try {
      const { turnId } = await cold.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-slow-browser", text: "hi", integrations: { composio, browser } });
      const done = await events.until((e) => e.type === "turn.completed" && e.turnId === turnId, 60_000) as Extract<RuntimeEvent, { type: "turn.completed" }>;
      expect(done).toMatchObject({ ok: true });
      expect(done.toolsUnavailable).toBeUndefined();
      const dumped = seen();
      expect(dumped.mcpAtPrompt).toMatchObject({ murage_connectors: "connected", browser: "pending" });
      expect(dumped.promptAtMs).toBeLessThan(NOT_HELD_MS);
      expect(controls().some((c) => c.request.subtype === "mcp_reconnect")).toBe(false);
    } finally {
      events.stop();
      await cold.dispose();
    }
  }, 60_000);

  it("W-NAMED: an optional server still connecting when the prompt goes out is named to the bot exactly once, in front of the user's text", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 200, browser: 20_000 });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-named-browser", text: "open the page", integrations: { composio, browser } });
    expect(await completed(turnId)).toMatchObject({ ok: true });
    const dumped = seen();
    expect(dumped.mcpAtPrompt).toMatchObject({ murage_connectors: "connected", browser: "pending" });
    const prompt = dumped.prompt.message.content;
    expect(prompt.split(LOADING_LINE).length - 1).toBe(1);
    expect(prompt.indexOf(LOADING_LINE)).toBeLessThan(prompt.indexOf("open the page"));
    expect(prompt.split("[Murage:").length - 1).toBe(1);
  }, 60_000);

  it("W-QUIET: optional servers that are connected when the prompt goes out add no line", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 200, browser: 0 });
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-quiet-browser", text: "hi", integrations: { composio, browser } });
    expect(await completed(turnId)).toMatchObject({ ok: true });
    const dumped = seen();
    expect(dumped.mcpAtPrompt).toMatchObject({ murage_connectors: "connected", browser: "connected" });
    expect(dumped.prompt.message.content).not.toContain("[Murage:");
  }, 60_000);

  it("asks a kept process again before its next turn", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-kept", text: "one", integrations: { composio } });
    await completed(first.turnId);
    const before = controls().filter((c) => c.request.subtype === "mcp_status").length;
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-kept", text: "two", integrations: { composio } });
    const done = await completed(second.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(done.toolsUnavailable).toBeUndefined();
    // The kept process was asked again before the second prompt.
    expect(controls().filter((c) => c.request.subtype === "mcp_status").length).toBeGreaterThan(before);
  }, 60_000);

  it("a kept process whose connected-apps bridge died between turns is replaced by a FRESH process that has this turn's credentials", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    process.env.FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED = "1";
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const killFile = join(scratch, "kill");
    process.env.FAKE_CLAUDE_MCP_KILL_FILE = killFile;
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bridge-died", text: "one", integrations: { composio: composioWithToken() } });
    await completed(first.turnId);
    const firstPid = (JSON.parse(readFileSync(dump, "utf8")) as { pid: number }).pid;
    // Settlement emptied the credential file; then the bridge dies.
    const credPath = seen().credFile.path!;
    expect(JSON.parse(readFileSync(credPath, "utf8"))).toEqual({});
    writeFileSync(killFile, "murage_connectors");
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-bridge-died", text: "two", integrations: { composio: composioWithToken() } });
    const done = await completed(second.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(done.toolsUnavailable).toBeUndefined();
    // REPLACES "the same kept process" (ruling 1): the S2 barrier failed (the bridge was dead, claude-s2-barrier.ts: a false result means
    // recycle and submit cold), so the turn runs on a fresh process; its bridge listed its tools with this turn's token.
    expect((JSON.parse(readFileSync(dump, "utf8")) as { pid: number }).pid).not.toBe(firstPid);
    expect(seen().mcpAtPrompt.murage_connectors).toBe("connected");
    expect(seen().prompt.message.content).not.toContain("[Murage:");
  }, 60_000);

  const pidOf = () => (JSON.parse(readFileSync(dump, "utf8")) as { pid: number }).pid;
  const custom = { venice: { command: process.execPath, args: [IDLE_MCP], env: {} } };
  const turnOn = async (threadId: string, text: string) => completed((await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, integrations: { custom } })).turnId);

  it("a custom server that failed on a kept process gets a FRESH process, and the turn has it back", async () => {
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ venice: 0 });
    const killFile = join(scratch, "kill");
    process.env.FAKE_CLAUDE_MCP_KILL_FILE = killFile;
    await turnOn("t-opt-back", "one");
    const firstPid = pidOf();
    writeFileSync(killFile, "venice");
    await turnOn("t-opt-back", "two");
    // REPLACES "the same pid, one reconnect" (ruling 1): a failed server ends the S2 barrier, and the turn runs cold on a fresh process.
    expect(pidOf()).not.toBe(firstPid);
    expect(seen().mcpAtPrompt.venice).toBe("connected");
  }, 60_000);

  it("a custom server still failing on each kept turn gets a fresh process on each of them, and every turn completes", async () => {
    // REPLACES "a custom server still failed after two kept turns recycles the process, and the next turn starts it fresh" (ruling 1):
    // there is no kept process left to recycle: every failed barrier relaunches cold, so no count builds up.
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    vi.stubEnv("FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED", "1");
    const killFile = join(scratch, "kill");
    process.env.FAKE_CLAUDE_MCP_KILL_FILE = killFile;
    await turnOn("t-opt-dead", "one");
    const pids = [pidOf()];
    for (const text of ["two", "three", "four"]) {
      writeFileSync(killFile, "venice");
      expect(await turnOn("t-opt-dead", text)).toMatchObject({ ok: true });
      pids.push(pidOf());
    }
    expect(new Set(pids).size).toBe(pids.length);
  }, 60_000);

  it("a server back between failures keeps its process: a fresh one per failed turn, the same one while it is up", async () => {
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const killFile = join(scratch, "kill");
    process.env.FAKE_CLAUDE_MCP_KILL_FILE = killFile;
    await turnOn("t-opt-flap", "one");
    const firstPid = pidOf();
    // REPLACES the same-pid-after-failure assertions (ruling 1): each failed turn runs on a fresh process.
    let previous = firstPid;
    for (const text of ["two", "three", "four"]) {
      writeFileSync(killFile, "venice"); await turnOn("t-opt-flap", text);
      expect(pidOf()).not.toBe(previous); previous = pidOf();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    await turnOn("t-opt-flap", "five");
    // the server is up: the kept process of turn four answers turn five (the S2 "asks a kept process again" path)
    expect(pidOf()).toBe(previous);
  }, 60_000);

  it("a slow reconnect (2.5 s) on a kept process: the turn starts before its prompt, completes with its apps, and shows no loading chip", async () => {
    // REPLACES "shows the loading chip on a kept process's slow check, on that turn" (ruling B): on the S2 kept path the barrier runs
    // before turn.started (startLiveTurn is released by the gate), so no chip can sit on that turn; turn.started is not moved.
    // The chip itself stays pinned by "holds the turn until slow connected apps (8 s) connect, then runs with their tools" (S1/cold).
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    process.env.FAKE_CLAUDE_MCP_RECONNECT_MS = JSON.stringify({ murage_connectors: 2_500 });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-warm-chip", text: "one", integrations: { composio } });
    await completed(first.turnId);
    const firstPid = pidOf();
    const reconnects = () => controls().filter(c => c.request.subtype === "mcp_reconnect" && c.request.serverName === "murage_connectors").length;
    const before = reconnects();
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-warm-chip", text: "two", integrations: { composio } });
    const done = await completed(second.turnId);
    expect(done).toMatchObject({ ok: true });
    expect(done.toolsUnavailable).toBeUndefined();
    expect(pidOf()).toBe(firstPid);
    expect(reconnects() - before).toBe(1);
    const ofTurn = recorder.events.filter((e) => e.turnId === second.turnId);
    const turnStarted = ofTurn.filter((e) => e.type === "turn.started");
    expect(turnStarted).toHaveLength(1);
    expect(Date.parse(turnStarted[0]!.createdAt)).toBeLessThanOrEqual(seen().promptWallMs);
    expect(ofTurn.some((e) => e.type === "item.started" && (e as { itemId?: string }).itemId === `mcp-wait-${second.turnId}`)).toBe(false);
    expect(seen().prompt.message.content).toContain("two");
    expect(seen().prompt.message.content).not.toContain("[Murage:");
  }, 60_000);

  it("takes this turn's credentials back out when a kept process's turn is refused at submission", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-refused", text: "one", integrations: { composio: composioWithToken() } });
    await completed(first.turnId);
    const credPath = seen().credFile.path!;
    await expect(instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-refused", text: "two", integrations: { composio: composioWithToken() },
      beforeSubmit: () => { throw new Error("refused at submission"); },
    })).rejects.toThrow("refused at submission");
    expect(JSON.parse(readFileSync(credPath, "utf8"))).toEqual({});
  }, 60_000);

  it("tells the boundary a turn refused at the second fence (after the MCP wait) was never written", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    let fences = 0;
    const notWritten = vi.fn();
    const boundary = new TurnSubmissionBoundary();
    boundary.onNotWritten(notWritten);
    boundary.started(instance.adapter.capabilities.fencedWrites);
    // a fresh process: the first fence passes before the spawn, the second runs after the MCP wait and before the prompt is written;
    // through the real boundary the sole attempt proven unwritten withdraws the stamp exactly once (per attempt, never arg-less)
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-second-fence", text: "one", integrations: { composio },
      beforeSubmit: () => boundary.beforeSubmit(() => { if (++fences >= 2) throw new Error("refused at the second fence"); }),
      attemptNotWritten: (id) => boundary.attemptNotWritten(id),
      notWritten: () => boundary.notWritten(),
    }).catch(() => undefined);
    await vi.waitFor(() => expect(fences).toBeGreaterThanOrEqual(2), { timeout: 30_000 });
    await vi.waitFor(() => expect(notWritten).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(boundary.canRetry).toBe(true);
  }, 60_000);

  it("D3: the launch attempt (no prompt bytes at spawn) and a second fence refused through the REAL boundary: every attempt unwritten, the turn may rebuild, nothing sent", async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0 });
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    let fences = 0;
    const wired = wiredBoundary(instance, () => { if (++fences >= 2) throw new Error("refused at the second fence"); });
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-d3-boundary", text: "one", integrations: { composio }, ...wired.input }).catch(() => undefined);
    await vi.waitFor(() => expect(fences).toBeGreaterThanOrEqual(2), { timeout: 30_000 });
    await vi.waitFor(() => expect(wired.withdraws).toHaveBeenCalled(), { timeout: 10_000 });
    expect(wired.boundary.hasReleasedSubmission).toBe(false);
    expect(wired.boundary.canRetry).toBe(true);
  }, 60_000);

  it("a build that refuses mcp_status: readiness unknown on the turn and in the notice, the CLI's own hold kept, and it is not asked again", async () => {
    process.env.FAKE_CLAUDE_MCP_STATUS = "error";
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old-cli", text: "one", integrations: { composio } });
    const done = await completed(first.turnId);
    expect(done).toMatchObject({ ok: true, mcpReadiness: "unknown" });
    expect(done.toolsUnavailable).toBeUndefined();
    // 1.0.3.1: the permission broker (muragebox) is a required server, so an unchecked turn names it too
    expect(seen().prompt.message.content.startsWith(toolsMayBeLoadingNotice(["connected apps", "approvals"]))).toBe(true);
    const asked = controls().filter((c) => c.request.subtype === "mcp_status").length;
    expect(asked).toBe(1);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old-cli", text: "two", integrations: { composio } });
    expect(await completed(second.turnId)).toMatchObject({ ok: true, mcpReadiness: "unknown" });
    expect(controls().filter((c) => c.request.subtype === "mcp_status").length).toBe(asked);
    // A new process of the same build keeps the CLI's own bounded start-up hold.
    const other = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-old-cli-2", text: "one", integrations: { composio } });
    await completed(other.turnId);
    expect(seen().env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS).toBeUndefined();
    expect(seen().env).toMatchObject(claudeMcpStartupEnv(false));
  }, 60_000);

  it("a kept process spawned with the start-up hold off is replaced once its build is learned not to answer mcp_status", async () => {
    process.env.FAKE_CLAUDE_MCP_STATUS = "error";
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold", text: "one", integrations: { composio } });
    await completed(first.turnId);
    const firstDump = seen() as ReturnType<typeof seen> & { pid: number };
    // The learning turn's process was launched with the CLI's own hold off.
    expect(firstDump.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS).toBe("0");
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold", text: "two", integrations: { composio } });
    await completed(second.turnId);
    const secondDump = seen() as ReturnType<typeof seen> & { pid: number };
    // A new process with the CLI's native hold, not the pooled one with none.
    expect(secondDump.pid).not.toBe(firstDump.pid);
    expect(secondDump.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS).toBeUndefined();
    expect(secondDump.env).toMatchObject(claudeMcpStartupEnv(false));
    // REPLACES "from then on that process is kept" (ruling A): a build that does not answer mcp_status is never S2-eligible
    // (design LASTRESORT-A3F-S2-CLAUDE-1018.md section 2 line 24), so a mounted turn on it is single-use: a fresh process each turn.
    // The product gates it in three independent places: the reuse decision (claude.ts spawnReason, mounted-single-use), the settle
    // path (retire only when claudeMcpStatusSupport !== "unsupported"), and the s2Eligible initialiser at spawn. The initialiser is
    // redundant with the other two (every consumer of s2Eligible is behind one of them), so removing only it (mutant M4) is an
    // EQUIVALENT mutant, proved in the pack; this row goes red on removing either of the other two.
    const third = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-hold", text: "three", integrations: { composio } });
    await completed(third.turnId);
    expect((seen() as unknown as { pid: number }).pid).not.toBe(secondDump.pid);
    // A process on a build that does not answer mcp_status never enters the S2 barrier, so it is never sent mcp_reconnect on any of its turns.
    expect(controls().filter((c) => c.request.subtype === "mcp_reconnect")).toEqual([]);
  }, 60_000);

  // Enforced in the serial timing run (MURAGE_TEST_TIMING=1, on the quiet timing box under its lock; a MURAGE_ key without a TEST word is scrubbed by server/testing/murage-env.mjs, so this name is the one a test sees); sharded and loaded runs skip it, as worker-slices does.
  // REPLACES the 50 ms "near-zero" bound (MurageMain ruling): that bound predates S2. S2's own pass rule is handoffs/designs/LASTRESORT-A3F-S2-CLAUDE-1018.md
  // section 6 (line 44): p50(d) <= 300 ms and p95(d) <= 600 ms, d = added send-to-prompt time of a kept mounted turn over the same turn with no MCP gate.
  // The reconnect-per-kept-turn count has its own row below, which runs everywhere.
  it.skipIf(process.env.MURAGE_TEST_TIMING !== "1")("adds near-zero latency to a kept process's turn when everything is ready", { timeout: 120_000, ...windowsPerfBudget() }, async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0, "murage-memory": 0, agents: 0 });
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const mounts = { composio, "murage-memory": { ...composio, args: [IDLE_MCP] }, agents: { ...composio, args: [IDLE_MCP] } };
    const pct = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.max(0, Math.ceil(q * values.length) - 1))]!;
    const measure = async (threadId: string, integrations: Record<string, unknown> | undefined): Promise<number[]> => {
      const warmUp = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "warm", ...(integrations ? { integrations } : {}) });
      await completed(warmUp.turnId);
      const samples: number[] = [];
      for (let i = 0; i < 20; i++) {
        const sentAt = Date.now();
        const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: `turn ${i}`, ...(integrations ? { integrations } : {}) });
        await completed(turnId);
        samples.push(seen().promptWallMs - sentAt);
      }
      return samples;
    };
    const reconnectsByServer = () => {
      const counts: Record<string, number> = {};
      for (const c of controls()) if (c.request.subtype === "mcp_reconnect") counts[c.request.serverName!] = (counts[c.request.serverName!] ?? 0) + 1;
      return counts;
    };
    const withoutSamples = await measure("t-latency-none", undefined);
    const beforeGate = reconnectsByServer();
    const gateSamples = await measure("t-latency-gate", mounts);
    const baseline = pct(withoutSamples, 0.5);
    const d = gateSamples.map((v) => v - baseline);
    const statusAsks = controls().filter((c) => c.request.subtype === "mcp_status").length;
    console.info(`MCP-GATE-LATENCY warm send-to-prompt: no MCP gate median ${baseline} ms, all-ready gate median ${pct(gateSamples, 0.5)} ms, added p50 ${pct(d, 0.5)} ms p95 ${pct(d, 0.95)} ms (status asks ${statusAsks})`);
    // REPLACES "no mcp_reconnect at all" (ruling 3): the S2 barrier reconnects every mounted server once per kept turn, in parallel
    // (handoffs/designs/LASTRESORT-A3F-S2-CLAUDE-1018.md section 2 step 3, lines 21-22; server/drivers/claude-s2-barrier.ts awaitClaudeS2Barrier, Promise.all over every mount name).
    // The warm-up turn is cold; the 20 measured turns are kept turns: exactly 20 reconnects per mounted server, never more.
    const after = reconnectsByServer();
    const added = Object.fromEntries(Object.entries(after).map(([name, n]) => [name, n - (beforeGate[name] ?? 0)]).filter(([, n]) => (n as number) > 0));
    expect(Object.keys(added)).toContain("murage_connectors");
    for (const n of Object.values(added)) expect(n).toBe(20);
    expect(pct(d, 0.5)).toBeLessThanOrEqual(300);
    expect(pct(d, 0.95)).toBeLessThanOrEqual(600);
  });

  it("reconnects each mounted server exactly once per kept turn (S2 barrier), never more", { timeout: 60_000 }, async () => {
    process.env.FAKE_CLAUDE_MCP_READY_MS = JSON.stringify({ murage_connectors: 0, "murage-memory": 0, agents: 0 });
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    const mounts = { composio, "murage-memory": { ...composio, args: [IDLE_MCP] }, agents: { ...composio, args: [IDLE_MCP] } };
    const reconnects = () => {
      const counts: Record<string, number> = {};
      for (const c of controls()) if (c.request.subtype === "mcp_reconnect") counts[c.request.serverName!] = (counts[c.request.serverName!] ?? 0) + 1;
      return counts;
    };
    const warm = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-recon-count", text: "warm", integrations: mounts });
    await completed(warm.turnId);
    const before = reconnects();
    for (let i = 0; i < 3; i++) {
      const previousPid = pidOf();
      const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-recon-count", text: `turn ${i}`, integrations: mounts });
      await completed(turnId);
      // A real reconnect starts new shim children. The conservative idle
      // inspection can retire that process after its turn, so a cold send
      // here establishes the next kept process instead of being a kept turn.
      // Drive exactly three actual kept turns; a driver that always runs cold
      // still fails the independent pid check and the original exact counts.
      if (pidOf() !== previousPid) {
        const coldPid = pidOf();
        const kept = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-recon-count", text: `kept turn ${i}`, integrations: mounts });
        await completed(kept.turnId);
        // MAIN RULING INT-CONFLICT-DEFAULT 48a79a9071 / 8989ed69d6e: independently prove a kept turn; preserve the three exact reconnect counts below.
        expect(pidOf()).toBe(coldPid);
      }
    }
    const after = reconnects();
    const added = Object.fromEntries(Object.entries(after).map(([name, n]) => [name, n - (before[name] ?? 0)]).filter(([, n]) => (n as number) > 0));
    expect(Object.keys(added)).toContain("murage_connectors");
    for (const n of Object.values(added)) expect(n).toBe(3);
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
