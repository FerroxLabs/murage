// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.28: a stopped Antigravity turn ends with its process, but a tool it had mounted may still be open. Stop says "Stopped" only when that
// tool closed too. Booted server, real routes and driver; the fixture decides what the mounted tools report after the engine ended.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../shared/engine-close-copy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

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
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
    const { CliMountRelay } = await import(${JSON.stringify(relay)});
    const finish = CliMountRelay.prototype.finish;
    // the engine is gone and its turn ended; the mounted tool answers later, as its bounded close does
    CliMountRelay.prototype.finish = async function (...args) {
      const marker = () => fs.statSync(file('hold-handover'), { throwIfNoEntry: false })?.mtimeMs, own = marker(); // this row's marker only
      const closed = await finish.apply(this, args);
      await new Promise(resolve => setTimeout(resolve, 1500));
      const answer = closed && !fs.existsSync(file('tool-stays-open'));
      fs.appendFileSync(file('closes.log'), answer + '\\n');
      setTimeout(() => { if (marker() === own) fs.rmSync(file('hold-handover'), { force: true }); }, 300);
      return answer;
    };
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
      return instance;
    };
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 45_000);
afterAll(async () => { await fixture?.close(); });

const newBot = async (name: string) => {
  const engines = (await api("GET", "/api/instances")).body.instances;
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "agy", model: engines.find((engine: any) => engine.instanceId === "agy").models.options[0].id } });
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
    if (open) expect(answer.body.code ?? answer.body.error).toBe(answer.body.code ? "provider_stop_unconfirmed" : ENGINE_STOP_UNCONFIRMED_SENTENCE);
  } finally { for (const name of ["tool-stays-open", "hold-handover"]) rmSync(file(name), { force: true }); }
}, 90_000);
