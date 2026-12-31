// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-codex-app-server.ts");
let fixture: VerificationServer, headers: Record<string, string> = {}, engines: any[] = [];
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const until = async (look: () => unknown, ms: number) => { for (const end = Date.now() + ms; ;) { if (await look()) return true; if (Date.now() > end) return false; await new Promise(resolve => setTimeout(resolve, 50)); } };
const processes = (engine: string) => readdirSync("/proc").filter(id => /^\d+$/.test(id)).map(Number).filter(id => {
  try { return id !== process.pid && readFileSync(`/proc/${id}/environ`, "utf8").split("\0").includes(`FAKE_STOP_ENGINE=${process.pid}-${engine}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${id}/status`, "utf8")); } catch { return false; }
});
const PLACES = ["cancel", "stop", "retry", "chat", "room"] as const;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    // a Codex that no signal reaches while the file is there, as one stuck in the kernel; the end of its process is watched as always
    const stuck = pid => { try { const own = fs.readFileSync('/proc/' + Math.abs(pid) + '/environ', 'utf8').split('\\0').find(v => v.startsWith('FAKE_STOP_ENGINE=')); return Boolean(own) && fs.existsSync(file('stays-' + own.slice(17).replace(/^\\d+-/, ""))); } catch { return false; } };
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => signal !== 0 && stuck(pid) ? true : kill(pid, signal);
    const { ChildProcess } = await import('node:child_process'), end = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (signal) { return signal !== 0 && this.pid && stuck(this.pid) ? true : end.call(this, signal); };
    // Count calls at the driver boundary without altering the real interrupt or its receipt.
    const { CodexDriver } = await import(${JSON.stringify(new URL("./drivers/codex.ts", import.meta.url).href)});
    const create = CodexDriver.create;
    CodexDriver.create = async function (input) {
      const instance = await create.call(this, input), interrupt = instance.adapter.interruptTurn.bind(instance.adapter);
      instance.adapter.interruptTurn = (...args) => {
        fs.appendFileSync(file('pressed-' + args[0]), 'x');
        return interrupt(...args);
      };
      return instance;
    };
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    for (const n of ${JSON.stringify(PLACES)}) cfg.instances['x-' + n] = { driver: 'codex', displayName: 'Codex', config: { cli: ${JSON.stringify(CLI)}, fullAuto: false }, environment: { FAKE_CODEX_MODE: ['chat', 'room'].includes(n) ? 'tool-hold' : 'approval', FAKE_CODEX_UNIQUE_THREADS: '1', FAKE_STOP_ENGINE: '${process.pid}-x-' + n } };
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  engines = (await api("GET", "/api/instances")).body.instances;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

for (const place of PLACES) it.concurrent(`${place}: a refused Codex Stop keeps the turn until its real end, then work resumes`, async ({ expect }) => {
  const instanceId = `x-${place}`;
  const made = await api("POST", "/api/bots", { name: `Late ${place}`, modelSelection: { instanceId, model: engines.find(entry => entry.instanceId === instanceId).models.options[0].id } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  let threadId: string = bot.threadId, base = `/api/bots/${bot.id}`;
  expect((await api("PATCH", base, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  const routine = place !== "chat" && place !== "room";
  const prompt = "__fixture_permission_tool__ write the line";
  const run = async (id: string) => (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === id);
  let routineId: string, first: string | undefined;
  const start = async () => (await api("POST", `/api/routines/${routineId}/run`)).body.run.id;
  const cancel = (id: string) => api("POST", `/api/routine-runs/${id}/cancel`);
  if (place === "room") {
    const room = (await api("POST", "/api/groups", { name: "Late room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    threadId = room.threadId; base = `/api/groups/${room.id}`;
  }
  const work = async (id = threadId) => ((await api("GET", `/api/threads/${id}/messages?limit=80`)).body.messages as any[])
    .filter(row => routine ? row.card?.requestHandle && !row.card.dismissed && row.card.answered === undefined : row.tool?.name === "sleep 3600").length;
  const busy = async () => place === "room" ? Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => base.endsWith(group.id)).busyBotId) : (await api("GET", `${base}/tasks/${threadId}`)).body.task.busy;
  const press = () => api("POST", `${base}/interrupt`, { threadId }), send = () => api("POST", `${base}/messages`, { text: prompt, threadId });
  if (routine) {
    routineId = (await api("POST", "/api/routines", { name: "Late", prompt, botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" })).body.routine.id;
    first = await start();
    expect(await until(async () => (await run(first!)).threadId, 20_000)).toBe(true);
    threadId = (await run(first!)).threadId;
  } else expect((await send()).status).toBe(202);
  expect(await until(async () => await work() === 1, 20_000)).toBe(true);
  const hold = file(`stays-${instanceId}`);
  writeFileSync(hold, "");
  try {
    const owned = processes(instanceId);
    expect(owned.length).toBeGreaterThan(0);
    for (const id of owned) process.kill(id, "SIGSTOP");
    const refused = place === "cancel" ? await cancel(first!) : await press();
    if (routine) expect((await run(first!)).status).toBe("cancelled");
    const presses = () => readFileSync(file("pressed-" + threadId), "utf8").length;
    const before = presses();
    const next = await press();
    expect({ alive: processes(instanceId).length > 0, busy: await busy() }).toEqual({ alive: true, busy: true });
    expect.soft(next).toMatchObject({ status: 409, body: { code: "provider_stop_unconfirmed" } });
    expect.soft(presses(), place).toBeGreaterThan(before);
    expect.soft(refused.status, place).toBe(409);
    if (place === "retry") {
      // Only a fresh signal from the owner can end this still-frozen engine.
      rmSync(hold);
      await press();
      expect(await until(() => processes(instanceId).length === 0, 8_000), "Stop reached the process").toBe(true);
    }
  } finally {
    rmSync(hold, { force: true });
    for (const id of processes(instanceId)) process.kill(id, "SIGKILL");
  }
  expect(await until(() => processes(instanceId).length === 0, 8_000)).toBe(true);
  expect(await until(async () => await busy() === false, 8_000), place).toBe(true);
  if (routine) expect(await work()).toBe(0);
  const seen = await work();
  expect((await send()).status).toBe(202);
  expect(await until(async () => await work() > seen, 20_000)).toBe(true);
  expect((await press()).status).toBe(200);
  if (routine) {
    const second = await start();
    expect(await until(async () => { const task = (await run(second)).threadId; return task && await work(task); }, 20_000)).toBe(true);
    expect((await cancel(second)).status).toBe(200);
  }
}, 110_000);
