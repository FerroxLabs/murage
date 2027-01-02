import { stoppedTurnFixture } from "./testing/stopped-turn-fixture.ts";
import { engineCloseGate } from "./testing/engine-close-gate.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { freePortBlock } from "./testing/ports.ts";
import { FIXTURE_STARTUP_MS } from "./testing/fake-engine-server.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { RESTORE_NOT_CLOSED, W1, W1_LINE } from "./testing/sr11-words.ts";

// Every wait in these tests ends on the state it names, or on a definitive
// failure (the server exited, the restore answered without reaching Git, the
// writer reached the engine) — never on a wall-clock window. Under load the
// same steps take longer; they must not change the outcome. The test timeout
// stays the only hang guard, and its abort signal still runs cleanup.
//
// The Stop → close window: the Claude driver's interrupt requests SIGTERM and
// returns, so the bot reads idle at once, while the turn's project-folder
// writer lease is released only when the CLI child closes and `turn.completed`
// reaches the bus. The bus delivers synchronously in registration order and
// the lease subscriber precedes the SSE runtime broadcast, so the frame is
// observable only after the lease was released. FAKE_CLAUDE_SIGTERM_DELAY_MS
// makes the fake CLI take a fixed time to close, so a test can stand inside
// that window deterministically (STOPRESTORE1).

type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
type Answer = { status: number; body: any };

interface Fixture {
  closeGate?: ReturnType<typeof engineCloseGate>;
  root: string; project: string; marker: string; dump: string; ready: string; release: string;
  child: ChildProcess; api: Api; events: SseRecorder; healthyAt: number;
  until: <T>(what: string, check: () => T | Promise<T>) => Promise<NonNullable<T>>;
  /** Bot on `project` with the host computer off. */
  create: () => Promise<any>;
  /** Run one held turn on the bot (the fixture engine hangs), returning the
   * thread id and the engine child's pid once it has the prompt. */
  holdTurn: (botId: string, text: string) => Promise<{ threadId: string; pid: number }>;
  /** The bot's newest checkpoint hash for `project`. */
  checkpointOf: (botId: string) => Promise<string>;
  terminalFrame: (threadId: string) => any;
  stderr: () => string;
}

/** The fixture engine's pid is still a live process (not yet exited and reaped). */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function startFixture(signal: AbortSignal, options: { env?: Record<string, string>; gateRestore?: boolean; gateClose?: boolean; singleUse?: boolean; legacyRequestedStop?: boolean; fault?: "reply" | "watchdog" } = {}): Promise<Fixture> {
  const realGit = execFileSync(process.platform === "win32" ? "where.exe" : "which", [process.platform === "win32" ? "git.exe" : "git"], { windowsHide: true, encoding: "utf8" }).trim().split(/\r?\n/)[0]!;
  const root = mkdtempSync(join(tmpdir(), "murage-restore-admission-"));
  const data = join(root, "data"), bin = join(root, "bin"), project = join(root, "project");
  const ready = join(root, "restore-ready"), release = join(root, "restore-release"), dump = join(root, "fake-engine.json");
  for (const path of [data, bin, project]) mkdirSync(path);
  const marker = join(project, "work.txt"); writeFileSync(marker, "checkpoint contents");
  // Only this fixture's execFile preload uses the wrapper. Every real Git operation
  // delegates unchanged, except restore waits at an explicit readiness gate.
  // The gate holds until the test releases it (the finally block always
  // does) or until the server that spawned it is gone. Tests that only need
  // "the restore reached Git" pre-open the gate and keep the ready marker.
  if (!options.gateRestore) writeFileSync(release, "open");
  const gate = join(bin, "git-gate.cjs");
  writeFileSync(gate, `const fs=require('node:fs');const cp=require('node:child_process');(async()=>{const args=process.argv.slice(2);if(args[0]==='restore'){const parent=process.ppid;fs.writeFileSync(${JSON.stringify(ready)},'ready');while(!fs.existsSync(${JSON.stringify(release)})){try{process.kill(parent,0);}catch{process.stderr.write('fixture restore gate lost its server');process.exit(2);}await new Promise(r=>setTimeout(r,10));}}const result=cp.spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit',env:process.env,windowsHide:true});process.exit(result.status??1);})().catch(()=>process.exit(2));\n`, { mode: 0o700 });
  // Patch only this fixture process's execFile entry. A .cmd on PATH cannot be
  // execFile'd on Windows; this keeps the real Git args, cwd, env and callback.
  const preload = join(bin, "git-gate.mjs");
  writeFileSync(preload, `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
const original=cp.execFile;
cp.execFile=function(file,args,...rest){
  if(file!=='git')return original.call(this,file,args,...rest);
  if(args[0]==='restore')return original.call(this,process.execPath,[${JSON.stringify(gate)},...args],...rest);
  return original.call(this,${JSON.stringify(realGit)},args,...rest);
};
syncBuiltinESMExports();
${options.singleUse ? `
const { writeFileSync } = await import('node:fs');
const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
const create = ClaudeDriver.create;
ClaudeDriver.create = async function (input) {
  const instance = await create.call(this, input);
  const awaitTeardown = instance.adapter.awaitTurnTeardown.bind(instance.adapter);
  instance.adapter.awaitTurnTeardown = async (...args) => {
    const result = await awaitTeardown(...args);
    writeFileSync(${JSON.stringify(join(root, "teardown-result"))}, String(result.closeConfirmed));
    return result;
  };
  return instance;
};
` : ""}`);
  const fakeCli = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", features: options.singleUse ? { warmS2r: false } : undefined, instances: { fixture: { driver: "claudeAgent", config: { cli: fakeCli } } } }));
  const port = await freePortBlock([0, 1]), secret = "7".repeat(64);
  const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const execution = stoppedTurnFixture(root, { legacyRequestedStop: options.legacyRequestedStop });
  const closeGate = options.gateClose ? engineCloseGate(root) : undefined;
  // fault "reply": the Stop steps' first durable write (the reply state) fails, as a full or read-only disk would; the engine still stops.
  // fault "watchdog": the stalled-turn watchdog's stop runs and the engine closes, then the stop's bookkeeping throws an unexpected error.
  const faults = {
    reply: ["  callSpeech.invalidate(threadId);\n  try { replyState.invalidate(threadId); }\n  catch (error) {\n    try { botCalls", '  callSpeech.invalidate(threadId);\n  try { throw new Error("fixture: the reply state write failed"); }\n  catch (error) {\n    try { botCalls'],
    watchdog: ["      void interruptDirectThread(turn.botId, turn.threadId, stalledRun.generation).then(closed => {", '      void interruptDirectThread(turn.botId, turn.threadId, stalledRun.generation).then(()=>{throw new Error("fixture: the stop bookkeeping failed");}).then(closed => {'],
  } as const;
  const replyFault = join(bin, "stop-fault.mjs");
  if (options.fault) writeFileSync(replyFault, `import {isMainThread} from 'node:worker_threads';
import {registerHooks} from 'node:module';
const [anchor,replacement]=${JSON.stringify(faults[options.fault])};
if(isMainThread) registerHooks({load(url,context,next){
  const loaded=next(url,context);
  if(!url.endsWith('/server/index.ts'))return loaded;
  const source=String(loaded.source);
  if(source.split(anchor).length!==2)throw Error('Stop fault anchor must match exactly once');
  return {...loaded,source:source.replace(anchor,replacement)};
}});
`);
  const child = spawn(process.execPath, [...execution.args, ...(closeGate?.args ?? []), ...(options.fault ? ["--import", pathToFileURL(replyFault).href] : []), "--import", pathToFileURL(preload).href, fileURLToPath(new URL("./index.ts", import.meta.url))], { windowsHide: true, cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...fixturePlatformEnv(),
    HOME: root, USERPROFILE: root, PATH: process.env.PATH, MURAGE_DATA_DIR: data,
    MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_DEV_DESKTOP_SECRET: secret, FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: dump,
    ...options.env,
  }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = ""; child.stderr!.on("data", chunk => { stderr += chunk; });
  const api: Api = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, signal, headers: { ...desktop, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const until = async <T>(what: string, check: () => T | Promise<T>): Promise<NonNullable<T>> => {
    for (;;) {
      if (signal.aborted) throw new Error(`test aborted while waiting for ${what}`);
      const value = await check();
      if (value) return value as NonNullable<T>;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited while waiting for ${what}: ${stderr.slice(-2000)}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  let events: SseRecorder | undefined;
  let healthyAt: number;
  try {
    await until("the server to answer health", async () => { try { return (await api("GET", "/api/health")).body.pid === child.pid; } catch { return false; } });
    healthyAt = performance.now();
    events = await openSse(`http://127.0.0.1:${port}/api/events`, desktop);
  } catch (error) {
    events?.close();
    await stopFixtureServer(child);
    await removeTempDir(root);
    throw error;
  }
  const frames = events;
  const create = async () => {
    const result = await api("POST", "/api/bots", { modelSelection: { instanceId: "fixture", model: "claude-sonnet-5" } });
    expect(result.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${result.body.bot.id}`, { cwd: project, computer: "off" })).status).toBe(200);
    return result.body.bot;
  };
  const holdTurn = async (botId: string, text: string) => {
    rmSync(dump, { force: true });
    const turn = await api("POST", `/api/bots/${botId}/messages`, { text });
    expect(turn.status).toBe(202);
    const threadId: string = turn.body.threadId;
    expect(threadId).toBeTruthy();
    // The dump is observable before its bytes are complete under load: wait
    // for a parseable record that names the engine's pid.
    const pid = await until("the fixture engine to receive the turn", () => {
      if (!existsSync(dump)) return 0;
      try { return Number(JSON.parse(readFileSync(dump, "utf8")).pid) || 0; } catch { return 0; }
    });
    expect(pid).toBeGreaterThan(0);
    return { threadId, pid };
  };
  const checkpointOf = async (botId: string) => {
    const checkpoints = await api("GET", `/api/bots/${botId}/checkpoints?cwd=${encodeURIComponent(project)}`);
    const checkpoint = checkpoints.body.checkpoints[0]?.hash;
    expect(checkpoint).toMatch(/^[a-f0-9]{40}$/);
    return checkpoint as string;
  };
  // MAIN RULING INT-CONFLICT-DEFAULT: native terminal evidence stays private; public SSE is unchanged.
  const terminalFrame = execution.terminalFrame;
  return { closeGate, root, project, marker, dump, ready, release, child, api, events: frames, healthyAt, until, create, holdTurn, checkpointOf, terminalFrame, stderr: () => stderr };
}

async function stopFixture(fixture: Fixture | undefined, pending: Array<Promise<unknown> | undefined>): Promise<void> {
  if (!fixture) return;
  writeFileSync(fixture.release, "cleanup");
  fixture.events.close();
  if (fixture.closeGate) writeFileSync(fixture.closeGate.release, "cleanup");
  for (const promise of pending) await promise?.catch(() => undefined);
  await stopFixtureServer(fixture.child);
  await removeTempDir(fixture.root);
}

// Windows TerminateProcess has no catchable SIGTERM. Only tests of that
// POSIX signal handler use this guard; admission and the Windows stop twin run.
const delayedSigterm = it.skipIf(process.platform === "win32");

it("does not dispatch a new project writer while the actual restore is held inside Git", async ({ signal }) => {
  let fixture: Fixture | undefined;
  let restore: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal, { gateRestore: true });
    const { api, until, dump, ready, release, marker, project } = fixture;
    const restorer = await fixture.create(), writer = await fixture.create();
    const { threadId: restorerThread } = await fixture.holdTurn(restorer.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(restorer.id);
    await api("POST", `/api/bots/${restorer.id}/interrupt`);
    await until("the restorer's interrupted turn to reach its terminal event", () => fixture!.terminalFrame(restorerThread));
    await until("the restorer to read idle", async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === restorer.id).busy === false);
    rmSync(dump, { force: true });
    writeFileSync(marker, "newer project contents");
    let restoreAnswer: Answer | undefined;
    restore = api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    restore.then(answer => { restoreAnswer = answer; }, () => undefined);
    await until("the restore to reach Git or answer", () => existsSync(ready) || restoreAnswer);
    expect(existsSync(ready), `restore answered before reaching Git: ${JSON.stringify(restoreAnswer)}`).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    const admission = await api("POST", `/api/bots/${writer.id}/messages`, { text: "must not reach the fake engine" });
    expect([202, 409]).toContain(admission.status);
    if (admission.status === 202) {
      // Refused, or dispatched to the engine (the dump); the assertion below tells them apart.
      await until("the writer to be refused or reach the engine", async () => {
        if (existsSync(dump)) return true;
        const bot = (await api("GET", "/api/bots?messages=50")).body.bots.find((bot: any) => bot.id === writer.id);
        return bot.busy === false && bot.messages.some((message: any) => /project|restor/i.test(message.tool?.name ?? ""));
      });
    }
    expect(existsSync(dump)).toBe(false);
    expect(existsSync(release)).toBe(false);
    writeFileSync(release, "continue");
    expect(await restore).toMatchObject({ status: 200, body: { ok: true } });
    expect(readFileSync(marker, "utf8")).toBe("checkpoint contents");
  } finally {
    await stopFixture(fixture, [restore]);
  }
  expect(fixture!.child.exitCode, fixture!.stderr()).toBe(0);
}, 30000);

delayedSigterm("Stop then an immediate Restore waits for the stopped turn's engine to close, then restores", async ({ signal }) => {
  let fixture: Fixture | undefined;
  let restore: Promise<Answer> | undefined;
  try {
    // The fixture CLI closes 2 s after SIGTERM; the engine close budget stays
    // at its 5 s default, so the restore admission must wait, not refuse.
    fixture = await startFixture(signal, { env: { FAKE_CLAUDE_SIGTERM_DELAY_MS: "2000" } });
    const { api, until, ready, marker, project } = fixture;
    const restorer = await fixture.create();
    const { threadId, pid } = await fixture.holdTurn(restorer.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(restorer.id);
    writeFileSync(marker, "newer project contents");
    const stop = api("POST", `/api/bots/${restorer.id}/interrupt`);
    stop.catch(() => undefined);
    // The shipped Stop confirms the engine close before it answers. While it
    // is in flight the engine child is still closing and the turn still
    // owns the folder: a concurrent Restore is refused, nothing restored.
    expect(processAlive(pid), "the fixture engine must still be closing while Stop is in flight").toBe(true);
    expect(fixture.terminalFrame(threadId)).toBeUndefined();
    expect(await api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint })).toMatchObject({ status: 409 });
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    expect(await stop).toMatchObject({ status: 200 });
    let restoreAnswer: Answer | undefined;
    restore = api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    restore.then(answer => { restoreAnswer = answer; }, () => undefined);
    await until("the restore to reach Git or answer", () => existsSync(ready) || restoreAnswer);
    expect(existsSync(ready), `restore answered before reaching Git: ${JSON.stringify(restoreAnswer)}`).toBe(true);
    // The writer lease is released on the engine's terminal event, which the
    // driver emits only once the child closed: reaching Git proves the
    // restore waited for the stopped turn rather than overlapping it.
    expect(processAlive(pid), "the restore reached Git while the stopped engine was still running").toBe(false);
    expect(await restore).toMatchObject({ status: 200, body: { ok: true } });
    expect(readFileSync(marker, "utf8")).toBe("checkpoint contents");
    await until("the stopped turn's terminal event", () => fixture!.terminalFrame(threadId));
  } finally {
    await stopFixture(fixture, [restore]);
  }
  expect(fixture!.child.exitCode, fixture!.stderr()).toBe(0);
}, 30000);

it("a restore while a live (not stopped) turn holds the project folder is refused at once", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    fixture = await startFixture(signal, { env: { FAKE_CLAUDE_SIGTERM_DELAY_MS: "2000" } });
    const { api, until, ready, marker, project } = fixture;
    const restorer = await fixture.create(), writer = await fixture.create();
    const { threadId: restorerThread } = await fixture.holdTurn(restorer.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(restorer.id);
    await api("POST", `/api/bots/${restorer.id}/interrupt`);
    await until("the restorer's interrupted turn to reach its terminal event", () => fixture!.terminalFrame(restorerThread));
    await until("the restorer to read idle", async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === restorer.id).busy === false);
    // Another bot now works in the same folder and nobody stopped it.
    const { threadId: writerThread, pid: writerPid } = await fixture.holdTurn(writer.id, "keep writing in the project");
    writeFileSync(marker, "newer project contents");
    const refused = await api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    expect(refused).toMatchObject({ status: 409, body: { code: "restore_folder_in_use" } });
    expect(refused.body.error).toMatch(/Another turn or restore is using this project folder/);
    // Refused immediately: the live turn is untouched and Git was never reached.
    expect(processAlive(writerPid)).toBe(true);
    expect(fixture.terminalFrame(writerThread)).toBeUndefined();
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    await api("POST", `/api/bots/${writer.id}/interrupt`);
    await until("the writer's interrupted turn to reach its terminal event", () => fixture!.terminalFrame(writerThread));
  } finally {
    await stopFixture(fixture, []);
  }
  expect(fixture!.child.exitCode, fixture!.stderr()).toBe(0);
}, 30000);

delayedSigterm("a stopped turn that does not close within the engine's budget refuses the restore as still closing, and a retry after the close succeeds", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    // A 1 s close budget (the isolated fixture may shorten it, never disable
    // it) against a CLI that takes 6 s to close after SIGTERM.
    fixture = await startFixture(signal, { env: { FAKE_CLAUDE_SIGTERM_DELAY_MS: "6000", MURAGE_PROVIDER_CLOSE_MS: "1000" }, legacyRequestedStop: true });
    const { api, until, ready, marker, project } = fixture;
    const restorer = await fixture.create();
    const { threadId, pid } = await fixture.holdTurn(restorer.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(restorer.id);
    writeFileSync(marker, "newer project contents");
    expect((await api("POST", `/api/bots/${restorer.id}/interrupt`)).status).toBe(200);
    await until("the restorer to read idle", async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === restorer.id).busy === false);
    expect(processAlive(pid)).toBe(true);
    const refused = await api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    expect(refused).toMatchObject({ status: 409, body: { code: "restore_stopped_turn_closing" } });
    expect(refused.body.error).toMatch(/stopped turn is still closing/);
    expect(refused.body.error).toMatch(/retry/i);
    // The bound expired while the engine was still closing: nothing was
    // restored and the stopped turn still owns the folder.
    expect(processAlive(pid), "the still-closing refusal must arrive while the engine is still closing").toBe(true);
    expect(fixture.terminalFrame(threadId)).toBeUndefined();
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    // The message says to retry: once the engine has closed, the retry restores.
    await until("the stopped turn's terminal event", () => fixture!.terminalFrame(threadId));
    expect(await api("POST", `/api/bots/${restorer.id}/checkpoints/restore`, { cwd: project, hash: checkpoint })).toMatchObject({ status: 200, body: { ok: true } });
    expect(readFileSync(marker, "utf8")).toBe("checkpoint contents");
  } finally {
    await stopFixture(fixture, []);
  }
  expect(fixture!.child.exitCode, fixture!.stderr()).toBe(0);
}, 30000);

// Windows stops the process tree immediately instead of delivering a POSIX
// signal to the fake. Prove the same lease boundary and restored bytes there.
it("shipped Stop with the engine close held: Restore is refused and nothing is restored when the close stays unconfirmed", async ({ signal }) => {
  let fixture: Fixture | undefined;
  let stop: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal, { gateClose: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000" } });
    const { api, until, project, marker, ready, closeGate } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(bot.id);
    writeFileSync(marker, "newer project contents");
    const live = await api("POST", `/api/bots/${bot.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    expect(live).toMatchObject({ status: 409, body: { error: "the bot is working: stop the turn before restoring files" } });
    stop = api("POST", `/api/bots/${bot.id}/interrupt`);
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    expect(fixture.terminalFrame(threadId)).toBeUndefined();
    // Held past the engine budget the shipped Stop answers provider_stop_unconfirmed and the turn keeps the folder.
    expect(await stop).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed", error: W1 } });
    const heldBot = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id);
    expect(heldBot.busy).toBe(true);
    const refused = await api("POST", `/api/bots/${bot.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(RESTORE_NOT_CLOSED);
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    // Releasing the held close is cleanup only: what happens to the lease after an unconfirmed shipped Stop is MAIN question 5.
    writeFileSync(closeGate!.release, "allow close");
  } finally { await stopFixture(fixture, [stop]); }
}, 30000);

// SR11 S-q (index.ts restore route, project-turn-leases.ts closeUnconfirmed): a restore asked by another, idle bot on the same
// project folder while every holder's engine never confirmed its close names a restart, never Stop.
for (const quiet of [false, true]) it(
  "SR11 S-q: Restore while every holder's engine close is unconfirmed is refused with the restart sentence, not Stop" +
    (quiet ? " (within 30 seconds of fixture readiness)" : ""),
  { timeout: FIXTURE_STARTUP_MS + 30_000, tags: quiet ? ["perf-budget"] : [] }, async ({ signal }) => {
  let fixture: Fixture | undefined;
  let stop: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal, { gateClose: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000" } });
    const { api, until, project, marker, ready, closeGate } = fixture;
    const bot = await fixture.create();
    const other = await fixture.create();
    await fixture.holdTurn(bot.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(bot.id);
    writeFileSync(marker, "newer project contents");
    stop = api("POST", `/api/bots/${bot.id}/interrupt`);
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    expect(await stop).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed" } });
    const refused = await api("POST", `/api/bots/${other.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe(RESTORE_NOT_CLOSED);
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    if (quiet) expect(performance.now() - fixture.healthyAt, "time from fixture readiness to the Restore receipt").toBeLessThanOrEqual(30_000);
    writeFileSync(closeGate!.release, "allow close");
  } finally { await stopFixture(fixture, [stop]); }
});

// SR11 S-d / S-g (index.ts): the conversation's own line when an engine child never confirms its close, driven through each trigger
// with no Stop pressed, so the trigger's own report is the only writer. Each row polls a bounded window and fails at its assertion.
const errorLines = async (api: Api, threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
    .filter(message => message.kind === "activity" && String(message.tool?.name ?? "").startsWith("error:")).map(message => message.tool.name);

// S-d: the turn ends on its own, its engine child's close stays held past the close budget, so the run is retained (settleDirect).
it("SR11 S-d: a turn that ends while its engine close stays unconfirmed shows the stuck-chat sentence", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    // MAIN :34852 approved the stuck timer (:34845). Exercise its 12 s floor within the existing poll.
    fixture = await startFixture(signal, { gateClose: true, singleUse: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000", MURAGE_ENGINE_STUCK_MS: "12000", FAKE_CLAUDE_MODE: "happy" } });
    const { api, until, closeGate } = fixture;
    const bot = await fixture.create();
    const turn = await api("POST", `/api/bots/${bot.id}/messages`, { text: "a turn that ends by itself" });
    expect(turn.status).toBe(202);
    const threadId: string = turn.body.threadId;
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    const teardown = join(fixture.root, "teardown-result");
    // The stuck timer starts after the driver's bounded wait for close.
    await until("the driver to report its teardown result", () => existsSync(teardown));
    expect(readFileSync(teardown, "utf8")).toBe("false");
    await expect.poll(() => errorLines(api, threadId), { timeout: 15_000 }).toEqual([W1_LINE]);
    writeFileSync(closeGate!.release, "allow close");
  } finally { await stopFixture(fixture, []); }
}, 45000);

// S-g: the engine is turned off in Settings while its turn runs; the reload cannot confirm the child closed, so the run is retired
// and retained (retainRetiredRun).
it("SR11 S-g: turning the engine off while its child never confirms its close shows the stuck-chat sentence", async ({ signal }) => {
  let fixture: Fixture | undefined;
  let off: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal, { gateClose: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000" } });
    const { api, until, closeGate } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "a turn the engine change ends");
    off = api("PATCH", "/api/instances/fixture", { enabled: false });
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    await expect.poll(() => errorLines(api, threadId), { timeout: 15_000 }).toContain(W1_LINE);
    expect((await errorLines(api, threadId)).filter(line => line === W1_LINE)).toHaveLength(1);
    writeFileSync(closeGate!.release, "allow close");
  } finally { await stopFixture(fixture, [off]); }
}, 45000);

// S-e: the owner types "stop"; a Stop step fails before the steps finish (the engine itself stops and confirms), so the typed stop is
// never a silent success: typedStopNow writes the line itself.
it("SR11 S-e: a typed stop whose Stop steps fail shows the stuck-chat sentence", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    fixture = await startFixture(signal, { fault: "reply" });
    const { api } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "a turn the owner stops by typing");
    const typed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "stop" });
    expect(typed).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed", error: W1 } });
    await expect.poll(() => errorLines(api, threadId), { timeout: 15_000 }).toContain(W1_LINE);
    expect((await errorLines(api, threadId)).filter(line => line === W1_LINE)).toHaveLength(1);
  } finally { await stopFixture(fixture, []); }
}, 45000);

// S-c: the engine goes silent past the chat's silence limit (60 s floor, checked each minute), the stalled-turn watchdog stops it (no Stop pressed), and the engine's close stays held. The line on
// this path has three writers, one line per run: interruptDirectThread's refusal (unconfirmedDirectStop), the watchdog's own catch, and
// the turn-end retain (S-d); the watchdog's catch alone still writes it (mutant SCONLY green), none of the three leaves no line (SCALL red).
it("SR11 S-c: the stalled-turn watchdog's stop with the engine close unconfirmed shows the stuck-chat sentence", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    fixture = await startFixture(signal, { gateClose: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000", MURAGE_TURN_STALL_MS: "60000" } });
    const { api, until, closeGate } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "a turn whose engine never answers");
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    await expect.poll(() => errorLines(api, threadId), { timeout: 15_000 }).toContain(W1_LINE);
    expect((await errorLines(api, threadId)).filter(line => line === W1_LINE)).toHaveLength(1);
    writeFileSync(closeGate!.release, "allow close");
  } finally { await stopFixture(fixture, []); }
}, 200000);

// S-c fault row: the watchdog's stop rejects with an unexpected error after the engine closed, so neither interruptDirectThread's
// refusal nor the turn-end retain writes the line: the watchdog's own catch is the only writer.
it("SR11 S-c fault: a watchdog stop that fails unexpectedly shows the stuck-chat sentence from the watchdog itself", async ({ signal }) => {
  let fixture: Fixture | undefined;
  try {
    fixture = await startFixture(signal, { fault: "watchdog", env: { MURAGE_TURN_STALL_MS: "60000" } });
    const { api } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "a turn whose engine never answers");
    await expect.poll(() => errorLines(api, threadId), { timeout: 170_000, interval: 1_000 }).toContain(W1_LINE);
    expect((await errorLines(api, threadId)).filter(line => line === W1_LINE)).toHaveLength(1);
  } finally { await stopFixture(fixture, []); }
}, 200000);

// Legacy requested-stop adapter (Stop returns once requested): the stopped-closing admission window.
for (const expire of [false, true]) it(`controlled Windows-compatible close boundary: Restore budget expires=${expire}`, async ({ signal }) => {
  let fixture: Fixture | undefined;
  let restore: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal, { gateClose: true, legacyRequestedStop: true, env: { MURAGE_PROVIDER_CLOSE_MS: "1000" } });
    const { api, until, project, marker, ready, closeGate } = fixture;
    const bot = await fixture.create();
    const { threadId } = await fixture.holdTurn(bot.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(bot.id);
    writeFileSync(marker, "newer project contents");
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
    await until("the engine close notification to be held", () => existsSync(closeGate!.ready));
    expect(fixture.terminalFrame(threadId)).toBeUndefined();
    restore = api("POST", `/api/bots/${bot.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    let answer: Answer | undefined;
    restore.then(value => { answer = value; }, () => undefined);
    await until("admission to wait or answer", () => existsSync(closeGate!.waiting) || answer);
    expect(answer, "the action must wait while close is unconfirmed").toBeUndefined();
    expect(existsSync(closeGate!.waiting)).toBe(true);
    if (expire) {
      expect(await restore).toMatchObject({ status: 409, body: { code: "restore_stopped_turn_closing" } });
      expect(existsSync(ready)).toBe(false);
      expect(readFileSync(marker, "utf8")).toBe("newer project contents");
      expect(fixture.terminalFrame(threadId)).toBeUndefined();
    } else {
      expect(existsSync(ready)).toBe(false);
      expect(readFileSync(marker, "utf8")).toBe("newer project contents");
    }
    writeFileSync(closeGate!.release, "allow close");
    if (expire) {
      await until("the stopped turn's terminal event", () => fixture!.terminalFrame(threadId));
      restore = api("POST", `/api/bots/${bot.id}/checkpoints/restore`, { cwd: project, hash: checkpoint });
    }
    expect(await restore).toMatchObject({ status: 200, body: { ok: true } });
    expect(readFileSync(marker, "utf8")).toBe("checkpoint contents");
    await until("the stopped turn's terminal event", () => fixture!.terminalFrame(threadId));
  } finally { await stopFixture(fixture, [restore]); }
}, 30000);

// Retain the original platform-specific receipt test alongside the controlled close-window cases.
it.runIf(process.platform === "win32")("Windows Stop then Restore joins the engine close before restoring", async ({ signal }) => {
  let fixture: Fixture | undefined;
  let stop: Promise<Answer> | undefined;
  try {
    fixture = await startFixture(signal);
    const { api, until, project, marker } = fixture;
    const bot = await fixture.create();
    const { threadId, pid } = await fixture.holdTurn(bot.id, "create fixture checkpoint");
    const checkpoint = await fixture.checkpointOf(bot.id);
    writeFileSync(marker, "newer project contents");
    stop = api("POST", `/api/bots/${bot.id}/interrupt`);
    stop.catch(() => undefined);
    await until("the stopped engine's terminal event", () => fixture!.terminalFrame(threadId));
    expect(processAlive(pid)).toBe(false);
    expect(await stop).toMatchObject({ status: 200 });
    expect(await api("POST", `/api/bots/${bot.id}/checkpoints/restore`, { cwd: project, hash: checkpoint })).toMatchObject({ status: 200, body: { ok: true } });
    expect(readFileSync(marker, "utf8")).toBe("checkpoint contents");
  } finally { await stopFixture(fixture, [stop]); }
}, 30000);
