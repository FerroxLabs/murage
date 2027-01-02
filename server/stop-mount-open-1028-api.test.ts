// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.28: a stopped Antigravity turn ends with its process, but a tool it had mounted may still be open. Stop says "Stopped" only when that
// tool closed too. Booted server, real routes and driver; the fixture decides what the mounted tools report after the engine ended.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../shared/engine-close-copy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string> = {};
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
/** Mounted tools that were closed, by the answer they gave. */
const closes = () => existsSync(file("closes.log")) ? readFileSync(file("closes.log"), "utf8").trim().split("\n") : [];

beforeAll(async () => {
  const driver = new URL("./drivers/antigravity.ts", import.meta.url).href;
  const relay = new URL("./drivers/cli-mount-relay.ts", import.meta.url).href;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.NODE_ENV = 'test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true; // the fake engine runs without the power block's helper
    process.env.MURAGE_MEMCORE = '1'; // a turn with memory mounts Murage's tools itself
    const fs = await import('node:fs'), path = await import('node:path');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    cfg.instances.agy = { driver: 'antigravityAgent', displayName: 'agy', config: { cli: ${JSON.stringify(join(SERVER_DIR, "testing", "fake-agy-cli.ts"))} }, environment: { FAKE_AGY_HOLD_AFTER_USAGE: '1', FAKE_AGY_RUN_HOOKS: '1' } };
    // the lead of a team: it hands work to a bot on agy while its own turn waits
    cfg.instances.lead = { ...cfg.instances.verification, displayName: 'lead', environment: { FAKE_CLAUDE_DUMP_EACH_TURN: '1', FAKE_CLAUDE_DUMP: file('lead.json'), FAKE_CLAUDE_HOLD_MARKER: 'pausework', FAKE_CLAUDE_HOLD_GATE: file('lead.go') } };
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
    const { CliMountRelay } = await import(${JSON.stringify(relay)});
    const finish = CliMountRelay.prototype.finish;
    // the engine is gone and its turn ended; the mounted tool answers later, as its bounded close does
    // One answer per mount, as the real close keeps one: a Stop asks several times, and a later ask must not read the file the test is removing.
    const answers = new WeakMap();
    CliMountRelay.prototype.finish = function (...args) {
      if (!answers.has(this)) answers.set(this, answerOnce.apply(this, args));
      return answers.get(this);
    };
    async function answerOnce(...args) {
      const marker = () => fs.statSync(file('hold-handover'), { throwIfNoEntry: false })?.mtimeMs, own = marker(); // this row's marker only
      const closed = await finish.apply(this, args);
      await new Promise(resolve => setTimeout(resolve, 1500));
      const open = fs.existsSync(file('tool-stays-open')) ? fs.readFileSync(file('tool-stays-open'), 'utf8') : undefined; // empty: every chat's tool, else the named chat's
      const answer = closed && !(open === '' || open === this.turn.threadId);
      fs.appendFileSync(file('closes.log'), answer + '\\n');
      setTimeout(() => { try { if (marker() === own) fs.rmSync(file('hold-handover'), { force: true }); } catch { /* the test is removing it too; a marker that stays keeps its row waiting */ } }, 300);
      return answer;
    }
    // the engine works while its turn id is still on the way to the run; it arrives after the mounted tool answered
    const { AntigravityDriver } = await import(${JSON.stringify(driver)});
    const create = AntigravityDriver.create;
    AntigravityDriver.create = async function (input) {
      const instance = await create.call(this, input), send = instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.sendTurn = async turn => {
        const started = await send(turn);
        while (fs.existsSync(file('hold-handover'))) await new Promise(resolve => setTimeout(resolve, 10));
        fs.appendFileSync(file('handed.log'), turn.threadId + '\\n');
        return started;
      };
      // the engine answers a Stop only after its turn ended and was released; or it fails then
      const stop = instance.adapter.interruptTurn.bind(instance.adapter);
      instance.adapter.interruptTurn = async (...args) => {
        const answer = await stop(...args);
        if (fs.existsSync(file('answers-late'))) await new Promise(resolve => setTimeout(resolve, 1000));
        if (fs.existsSync(file('stop-fails'))) throw new Error('the engine did not answer the Stop');
        return answer;
      };
      return instance;
    };
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 45_000);
// No Stop ends Murage itself: after every row the same server process still runs, or the row is red with how it ended and its last lines.
afterEach(() => expect({ exit: fixture.child.exitCode, signal: fixture.child.signalCode }, readFileSync(fixture.info.logPath, "utf8").slice(-4_000)).toEqual({ exit: null, signal: null }));
afterAll(async () => { await fixture?.close(); });

const newBot = async (name: string, instanceId = "agy") => {
  const engines = (await api("GET", "/api/instances")).body.instances;
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: engines.find((engine: any) => engine.instanceId === instanceId).models.options[0].id } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return made.body.bot as { id: string; threadId: string };
};
const messages = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
const engineRuns = (threadId: string) => expect.poll(async () => (await messages(threadId)).some(m => m.tool && !m.murageLine && !String(m.tool.name).startsWith("Run now")), { timeout: 30_000 }).toBe(true);

const turnState = async (bot: { id: string; threadId: string }, sendId: string) => (await api("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendId}`)).body;
type Stop = (bot: { id: string; threadId: string }) => Promise<() => Promise<{ status: number; body: any }>>;
const routineStop: (press: (bot: string, run: any) => Promise<{ status: number; body: any }>) => Stop = press => async bot => {
  const made = await api("POST", "/api/routines", { name: "Morning", prompt: "work", botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = (await api("POST", `/api/routines/${made.body.routine.id}/run`)).body.run.id as string;
  let run: any;
  await expect.poll(async () => (run = (await api("GET", `/api/bots/${bot.id}/routine-runs`)).body.runs?.find((one: any) => one.id === id)
    ?? (await api("GET", "/api/routines")).body.runs?.find((one: any) => one.id === id))?.threadId, { timeout: 30_000 }).toBeTruthy();
  await engineRuns(run.threadId);
  return () => press(bot.id, run);
};
const STOPS: [string, Stop][] = [
  ["the routine's Stop", routineStop((_bot, run) => api("POST", `/api/routine-runs/${run.id}/cancel`))],
  ["the chat's Stop on a routine", routineStop((bot, run) => api("POST", `/api/bots/${bot}/interrupt`, { threadId: run.threadId }))],
  ["the routine's Stop before the turn is handed over", bot => {
    writeFileSync(file("hold-handover"), "");
    return routineStop((_bot, run) => api("POST", `/api/routine-runs/${run.id}/cancel`))(bot);
  }],
  ["the chat's Stop on a routine before the turn is handed over", bot => {
    writeFileSync(file("hold-handover"), "");
    return routineStop((id, run) => api("POST", `/api/bots/${id}/interrupt`, { threadId: run.threadId }))(bot);
  }],
  ["the Stop of one message", async bot => {
    const sendId = randomUUID();
    expect(await api("POST", `/api/bots/${bot.id}/messages`, { text: "work", sendId })).toMatchObject({ status: 202 });
    await engineRuns(bot.threadId);
    // this Stop names the engine's turn: until that turn is handed over, it answers "stale" and stops nothing
    await expect.poll(() => existsSync(file("handed.log")) && readFileSync(file("handed.log"), "utf8").includes(bot.threadId), { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => (await turnState(bot, sendId)).turnId, { timeout: 10_000 }).toBeTruthy();
    const { attemptId, receiptRevision, bindingEpoch, turnId } = await turnState(bot, sendId);
    return () => api("POST", `/api/bots/${bot.id}/interrupt`, { contract: 1, actionId: "stop-mount", threadId: bot.threadId, sendId, attemptId, receiptRevision, bindingEpoch, turnId });
  }],
];
it.each(STOPS.flatMap(([name, stop]) => [[name, "stays open", stop], [name, "closes", stop]] as const))("%s, the mounted tool %s", async (_name, tool, stop) => {
  const open = tool === "stays open";
  try {
    const press = await stop(await newBot("Mount"));
    if (open) writeFileSync(file("tool-stays-open"), "");
    const before = closes().length;
    const answer = await press();
    expect(closes().slice(before), "the mounted tool never answered").toContain(String(!open));
    expect(answer.status, JSON.stringify(answer.body)).toBe(open ? 409 : 200);
    if (open) {
      expect(answer.body.ok).not.toBe(true);
      expect(answer.body.code ?? answer.body.error).toBe(answer.body.code ? "provider_stop_unconfirmed" : ENGINE_STOP_UNCONFIRMED_SENTENCE);
    }
  } finally { for (const name of ["tool-stays-open", "hold-handover"]) rmSync(file(name), { force: true }); }
}, 90_000);

// The same ending in a bot from another team that works on a run: its turn is over and released before its engine answers the Stop.
it.each([
  ["Cancel run", "stays open"], ["Stop on this computer", "stays open"], ["Stop the whole bot", "stays open"],
  ["Cancel run", "Stop fails"], ["Cancel run", "closes"],
] as const)("%s and a shared worker whose engine ended first: %s", async (button, engine) => {
  const name = `${button} ${engine}`;
  const lead = await newBot("Lead " + name, "lead"), worker = await newBot("Worker " + name);
  for (const [id, body] of [[lead.id, { section: name, chiefOfStaff: true, chiefScope: "section", autoApprove: true, acknowledgeLocalAuto: true }], [worker.id, { section: "Elsewhere" }]] as const) {
    const saved = await api("PATCH", `/api/bots/${id}`, body);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }
  expect((await api("PATCH", `/api/bots/${worker.id}/sharing`, { mode: "all" })).status).toBe(200);
  rmSync(file("lead.json"), { force: true });
  const made = await api("POST", "/api/routines", { name: "Report", prompt: "pausework", botId: lead.id, permissionMode: "auto", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const runId = (await api("POST", `/api/routines/${made.body.routine.id}/run`)).body.run.id as string;
  let asking: Promise<unknown> | undefined;
  try {
    let env: any;
    await expect.poll(() => {
      try { env = withTurnSecrets(JSON.parse(readFileSync(file("lead.json"), "utf8"))).mcpConfig.mcpServers.agents.env; } catch { /* not written yet */ }
      return env?.MURAGE_BOT_ID;
    }, { timeout: 30_000 }).toBe(lead.id);
    asking = fetch(fixture.info.url + "/api/internal/ask-bot", { method: "POST", headers: { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: lead.id, fromThreadId: env.MURAGE_THREAD_ID, toBotId: worker.id, message: "work" }) }).catch(() => undefined);
    const working = async () => ((await api("GET", `/api/bots/${worker.id}/tasks`)).body.tasks as any[]).find(task => task.busy)?.threadId as string | undefined;
    await expect.poll(working, { timeout: 30_000 }).toBeTruthy();
    const workThread = (await working())!;
    // its tool call is through and the engine works on: a Stop from here ends the turn first and answers after
    await expect.poll(async () => (await messages(workThread)).some(m => String(m.tool?.name).startsWith("auto-approved")), { timeout: 30_000 }).toBe(true);
    if (button === "Stop on this computer") expect((await api("PATCH", `/api/bots/${lead.id}`, { computer: null, acknowledgeLocalAuto: true })).status).toBe(200);
    writeFileSync(file("answers-late"), "");
    if (engine === "Stop fails") writeFileSync(file("stop-fails"), "");
    if (engine === "stays open") writeFileSync(file("tool-stays-open"), workThread); // the worker's only: the lead's engine confirms its own close
    const before = closes().length;
    const answer = button === "Cancel run" ? await api("POST", `/api/routine-runs/${runId}/cancel`)
      : button === "Stop on this computer" ? await api("POST", "/api/local-computer/interrupt", {}) : await api("POST", `/api/bots/${lead.id}/interrupt`, { all: true });
    expect(closes().slice(before), "the worker's mounted tool never answered").toContain(String(engine !== "stays open"));
    if (button === "Stop on this computer") expect(answer.body).toEqual({ ok: false, stopped: [{ botId: lead.id, threadId: env.MURAGE_THREAD_ID }], failed: [{ botId: worker.id, threadId: workThread }] });
    else if (button === "Stop the whole bot") expect(answer.body).toEqual({ ok: true, stopped: 0, unconfirmed: 1 });
    else expect({ status: answer.status, error: answer.body.error }).toEqual(engine === "closes" ? { status: 200, error: undefined } : { status: 409, error: ENGINE_STOP_UNCONFIRMED_SENTENCE });
    const runs = (await api("GET", "/api/routines")).body.runs as any[];
    expect(runs.find(run => run.id === runId)?.status).toBe("cancelled");
  } finally {
    for (const name of ["tool-stays-open", "stop-fails", "answers-late"]) rmSync(file(name), { force: true });
    await api("POST", `/api/routine-runs/${runId}/cancel`);
    await asking;
  }
}, 120_000);
