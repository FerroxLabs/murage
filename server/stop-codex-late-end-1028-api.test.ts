// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Codex cannot be ended at the owner's Stop, and ends by itself later. Until then the Stop says so; after it the chat and the room are
// free at the owner's next Stop, without a restart. Booted server, real routes, the real Codex driver and process stop; the engine is
// frozen and the hook drops the signals Murage sends it while a file exists, as for a process no signal ends.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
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
const PLACES = ["chat", "room"] as const;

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
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    for (const n of ['chat', 'room']) cfg.instances['x-' + n] = { driver: 'codex', displayName: 'Codex', config: { cli: ${JSON.stringify(CLI)}, fullAuto: false }, environment: { FAKE_CODEX_MODE: 'tool-hold', FAKE_CODEX_UNIQUE_THREADS: '1', FAKE_STOP_ENGINE: '${process.pid}-x-' + n } };
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  engines = (await api("GET", "/api/instances")).body.instances;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it.concurrent.each(PLACES)("%s: Stop says Codex has not ended, and the owner's next Stop after its end frees it", async place => {
  const instanceId = `x-${place}`;
  const made = await api("POST", "/api/bots", { name: `Late ${place}`, modelSelection: { instanceId, model: engines.find(entry => entry.instanceId === instanceId).models.options[0].id } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot; let threadId = bot.threadId as string, base = `/api/bots/${bot.id}`;
  expect((await api("PATCH", base, { computer: "off", browser: false, composio: false })).status).toBe(200);
  if (place === "room") {
    const room = (await api("POST", "/api/groups", { name: "Late room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    threadId = room.threadId; base = `/api/groups/${room.id}`;
  }
  const works = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=80`)).body.messages as any[]).filter(row => row.tool?.name === "sleep 3600").length;
  const busy = async () => place === "room" ? Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => base.endsWith(group.id)).busyBotId) : (await api("GET", `/api/bots/${bot.id}/tasks/${threadId}`)).body.task.busy;
  const press = () => api("POST", `${base}/interrupt`, { threadId }), send = (text: string) => api("POST", `${base}/messages`, { text, threadId });
  expect((await send("work")).status).toBe(202);
  expect(await until(async () => await works() === 1, 20_000)).toBe(true);
  writeFileSync(file(`stays-${instanceId}`), "");
  for (const id of processes(instanceId)) process.kill(id, "SIGSTOP");
  const refused = await press();
  expect({ status: refused.status, code: refused.body.code, alive: processes(instanceId).length > 0, busy: await busy() }).toEqual({ status: 409, code: "provider_stop_unconfirmed", alive: true, busy: true });
  // now it ends by itself
  rmSync(file(`stays-${instanceId}`), { force: true });
  for (const id of processes(instanceId)) process.kill(id, "SIGKILL");
  expect(await until(() => processes(instanceId).length === 0, 8_000)).toBe(true);
  expect(await until(async () => !await busy() || (await press()).status === 200, 20_000)).toBe(true);
  expect(await until(async () => !await busy(), 8_000)).toBe(true);
  expect((await send("again")).status).toBe(202);
  expect(await until(async () => await works() === 2, 20_000)).toBe(true);
  expect((await press()).status).toBe(200);
}, 110_000);
