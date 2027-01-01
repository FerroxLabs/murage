// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.28: the owner presses Stop while a project thread is still getting ready, before its engine is called. Nothing runs that an engine
// could confirm, so the Stop is done: no "did not confirm", the engine is never called, the other thread works on, and the thread's next
// message starts. Booted server, real routes; the fixture holds the setup in the engine's own session reset.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string> = {};
const bots: string[] = [];
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
/** The threads whose engine was called, in order. */
const called = () => existsSync(file("called.log")) ? readFileSync(file("called.log"), "utf8").trim().split("\n") : [];

beforeAll(async () => {
  const driver = new URL("./drivers/claude.ts", import.meta.url).href;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    for (const id of ['one', 'two']) cfg.instances[id] = { driver: 'claudeAgent', displayName: id, config: { cli: ${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))} }, environment: { FAKE_CLAUDE_MODE: 'hang', ...(id === 'one' ? { FAKE_CLAUDE_DUMP_LOG: file('first-engine-prompt') } : {}) } };
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
    const { ClaudeDriver } = await import(${JSON.stringify(driver)});
    const create = ClaudeDriver.create;
    ClaudeDriver.create = async function (input) {
      const instance = await create.call(this, input);
      if (input.instanceId !== 'two') return instance;
      const adapter = instance.adapter, send = adapter.sendTurn.bind(adapter), has = adapter.hasSession.bind(adapter), reset = adapter.resetSession.bind(adapter);
      const held = () => fs.existsSync(file('hold-setup'));
      adapter.sendTurn = turn => { fs.appendFileSync(file('called.log'), turn.threadId + '\\n'); return send(turn); };
      adapter.hasSession = threadId => held() || has(threadId);
      adapter.resetSession = async threadId => {
        if (held()) fs.writeFileSync(file('in-setup'), threadId);
        while (held()) await new Promise(resolve => setTimeout(resolve, 10));
        return reset(threadId);
      };
      return instance;
    };
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  const engines = (await api("GET", "/api/instances")).body.instances;
  for (const instanceId of ["one", "two"]) {
    const made = await api("POST", "/api/bots", { name: `Bot ${instanceId}`, modelSelection: { instanceId, model: engines.find((engine: any) => engine.instanceId === instanceId).models.options[0].id } });
    expect(made.status).toBe(201);
    bots.push(made.body.bot.id);
    await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  }
}, 45_000);
afterAll(async () => { if (fixture) rmSync(file("hold-setup"), { force: true }); await fixture?.close(); });

const PRESSES: [string, (room: string, thread: string) => Promise<{ status: number; body: any }>, unknown, boolean][] = [
  ["the thread's Stop", (room, threadId) => api("POST", `/api/groups/${room}/interrupt`, { threadId }), { ok: true }, true],
  ["the room's Stop", (room) => api("POST", `/api/groups/${room}/interrupt`, {}), { ok: true }, false],
  ["the bot's Stop", (_room, threadId) => api("POST", `/api/bots/${bots[1]}/interrupt`, { threadId }), { ok: true }, true],
  ["the bot's Stop everywhere", () => api("POST", `/api/bots/${bots[1]}/interrupt`, { all: true }), { ok: true, stopped: 1, unconfirmed: 0 }, true],
  // Stop all also stops the working thread (its engine confirms) and pauses the project: Resume, then the next message
  ["the project's Stop all", async (room) => {
    const answer = await api("POST", `/api/groups/${room}/project/control/stop`, {});
    expect((await api("POST", `/api/groups/${room}/project/control/resume`, {})).status).toBe(200);
    return answer;
  }, { stopped: { requests: 0, turns: 2, unconfirmed: 0 } }, false],
];
it.each(PRESSES)("%s while the thread gets ready is done at once: its engine is never called and its next message starts", async (name, press, answer, otherRunsOn) => {
  const n = PRESSES.findIndex(([label]) => label === name);
  const project = await api("POST", "/api/projects", { clientId: `stop-setup-${n}`, purpose: `Stop setup ${n}`, mode: "chat", members: bots, leadBotId: bots[0] });
  expect(project.status).toBe(200);
  const room = project.body.group.id as string;
  const lane = async (title: string) => (await api("POST", `/api/groups/${room}/tasks`, { title })).body.task.threadId as string;
  const send = (threadId: string, bot: string, text: string) => api("POST", `/api/groups/${room}/messages`, { text, threadId, sendId: `stop-setup-${n}-${text}`, responderId: bot });
  const lanes = async () => (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room).workingThreads ?? {};
  const a = await lane("A"), b = await lane("B");
  try {
    rmSync(file("first-engine-prompt"), { force: true });
    expect((await send(a, bots[0]!, "work")).status).toBe(202);
    // The slot appears during setup, before the engine has a turn it can confirm.
    await expect.poll(async () => existsSync(file("first-engine-prompt")) && (await lanes())[a]?.botId, { timeout: 20_000 }).toBe(bots[0]);
    writeFileSync(file("hold-setup"), "");
    expect((await send(b, bots[1]!, "first")).status).toBe(202);
    await expect.poll(() => existsSync(file("in-setup")) && readFileSync(file("in-setup"), "utf8"), { timeout: 20_000 }).toBe(b);
    expect(await press(room, b)).toEqual({ status: 200, body: answer });
    rmSync(file("hold-setup"), { force: true });
    await expect.poll(async () => (await lanes())[b] ?? null, { timeout: 10_000 }).toBeNull();
    expect(called()).not.toContain(b);
    expect((await lanes())[a]?.botId ?? null).toBe(otherRunsOn ? bots[0] : null);
    expect((await send(b, bots[1]!, "second")).status).toBe(202);
    await expect.poll(() => called().filter((thread) => thread === b).length, { timeout: 20_000 }).toBe(1);
  } finally {
    rmSync(file("hold-setup"), { force: true });
    await api("POST", `/api/groups/${room}/interrupt`, {});
    await expect.poll(async () => Object.keys(await lanes()).length, { timeout: 10_000 }).toBe(0);
  }
}, 90_000);
