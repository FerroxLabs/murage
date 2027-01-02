// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A routine that waits for the owner is cancelled, and a project with threads side by side is stopped, also when the engine's end is known
// only later. The chat, the routine and the project go on without a restart. Booted server, real routes and drivers, fake engines.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { sessionBoundAcpPermissionEnvironment } from "./testing/acp-permission-fixture.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const cli = (name: string) => JSON.stringify(join(DIR, "testing", name));
let fixture: VerificationServer, headers: Record<string, string> = {}, engines: any[] = [];
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const until = async (look: () => unknown, ms: number) => { for (const end = Date.now() + ms; ;) { if (await look()) return true; if (Date.now() > end) return false; await new Promise(resolve => setTimeout(resolve, 50)); } };
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=80`)).body?.messages as any[] ?? [];
const cards = async (threadId: string) => (await messages(threadId)).filter(row => row.kind === "options" && row.card);
const openCards = async (threadId: string) => (await cards(threadId)).filter(row => row.card.requestHandle && row.card.answered === undefined && !row.card.dismissed);
const run = async (id: string) => (await api("GET", "/api/routines")).body.runs.find((entry: any) => entry.id === id);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const fs = await import('node:fs'), path = await import('node:path');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    const add = (id, driver, cli, environment) => { cfg.instances[id] = { driver, displayName: id, config: { cli, fullAuto: false }, environment }; };
    add('x-grok', 'grokAgent', ${cli("fake-acp-cli.ts")}, ${JSON.stringify(sessionBoundAcpPermissionEnvironment({ FAKE_ACP_MODE: "permission", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_COMMAND: "printf 'tick' >> notes/log.md" }))});
    add('x-codex', 'codex', ${cli("fake-codex-app-server.ts")}, { FAKE_CODEX_MODE: 'approval', FAKE_CODEX_UNIQUE_THREADS: '1' });
    add('x-pi', 'piAgent', ${cli("fake-pi-cli.ts")}, { FAKE_PI_MODE: 'permission' });
    add('x-claude', 'claudeAgent', ${cli("fake-claude-cli.ts")}, { FAKE_CLAUDE_PERM_ANY_LINE: '1' });
    for (const lane of [0, 1, 2, 3, 4, 5, 6, 7]) add('x-lane-' + lane, 'claudeAgent', ${cli("fake-claude-cli.ts")}, {
      FAKE_CLAUDE_HOLD_MARKER: 'HOLDTURN', FAKE_CLAUDE_HOLD_GATE: file('gate-' + lane), FAKE_CLAUDE_HOLD_SEEN: file('held-' + lane),
    });
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    for (const driver of BUILT_IN_DRIVERS) {
      const create = driver.create;
      driver.create = async function (input) {
        const instance = await create.call(this, input);
        if (!String(input.instanceId).startsWith('x-')) return instance;
        const adapter = instance.adapter, stop = adapter.interruptTurn.bind(adapter);
        adapter.interruptTurn = async (threadId, turnId) => {
          const answer = await stop(threadId, turnId);
          return fs.existsSync(file('unsure-' + threadId)) ? { closeConfirmed: false, reason: 'timeout' } : answer;
        };
        return instance;
      };
    }
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  engines = (await api("GET", "/api/instances")).body.instances;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const bot = async (name: string, instanceId: string) => {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: engines.find(entry => entry.instanceId === instanceId)?.models?.options?.[0]?.id ?? "fake-model" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return made.body.bot as { id: string; threadId: string };
};
const PRESS = ["Cancel", "the chat's Stop"] as const;
describe.each(["x-grok", "x-codex", "x-pi", "x-claude"])("a routine on %s that waits for the owner", engine => {
  // Codex whose end cannot be shown at the Stop keeps this chat busy, in 1.0.27 as well: STOP-CODEX-ROUTINE-1029, not this table.
  it.concurrent.each(PRESS.flatMap(press => engine === "x-codex" ? [[press, false]] as const : [[press, false], [press, true]] as const))("%s (engine's end known only later: %s): cancelled, and chat and routine go on", async (press, unsure) => {
    const owner = await bot(`${engine} ${press} ${unsure}`, engine);
    const made = await api("POST", "/api/routines", { name: "Tick", prompt: "__fixture_permission_tool__ write the line", botId: owner.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const start = async () => {
      const id = (await api("POST", `/api/routines/${made.body.routine.id}/run`)).body.run?.id as string; let threadId = "";
      const waits = Boolean(id) && await until(async () => (threadId = (await run(id))?.threadId ?? "") && (await openCards(threadId)).length > 0, 20_000);
      return { id, threadId, waits };
    };
    const first = await start();
    expect(first.waits, JSON.stringify((await messages(first.threadId)).map(row => row.text ?? row.tool?.name))).toBe(true);
    if (unsure) writeFileSync(file(`unsure-${first.threadId}`), "");
    const answer = press === "Cancel" ? await api("POST", `/api/routine-runs/${first.id}/cancel`) : await api("POST", `/api/bots/${owner.id}/interrupt`, { threadId: first.threadId });
    const status = (await run(first.id))?.status;
    const busy = async () => (await api("GET", `/api/bots/${owner.id}/tasks/${first.threadId}`)).body.task?.busy;
    const free = await until(async () => await busy() === false, 12_000);
    rmSync(file(`unsure-${first.threadId}`), { force: true });
    const open = (await openCards(first.threadId)).length, seen = (await cards(first.threadId)).length;
    const sent = await api("POST", `/api/bots/${owner.id}/messages`, { text: "__fixture_permission_tool__ again", threadId: first.threadId });
    const chat = sent.status === 202 && await until(async () => (await cards(first.threadId)).length > seen, 15_000);
    await api("POST", `/api/bots/${owner.id}/interrupt`, { threadId: first.threadId }); await until(async () => await busy() === false, 8_000);
    const second = await start();
    if (second.id) await api("POST", `/api/routine-runs/${second.id}/cancel`);
    expect({ status, free, open, chat, routine: second.waits }).toEqual({ status: "cancelled", free: true, open: 0, chat: true, routine: true });
    if (!unsure) expect(answer.status).toBe(200);
  }, 110_000);
});

describe("a project with two threads at work", () => {
  it.concurrent.each([["the thread's Stop", false, 0], ["the thread's Stop", true, 2], ["Stop all", false, 4], ["Stop all", true, 6]] as const)("%s (engine's end known only later: %s): both threads go on", async (press, unsure, lanes) => {
    const one = await bot(`One ${press} ${unsure}`, `x-lane-${lanes}`), two = await bot(`Two ${press} ${unsure}`, `x-lane-${lanes + 1}`);
    const project = await api("POST", "/api/projects", { clientId: `stop-${press}-${unsure}`.replace(/\W+/g, "-"), purpose: `Stop ${press} ${unsure}`, mode: "chat", members: [one.id, two.id], leadBotId: one.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const room = project.body.group.id as string;
    const lane = async (title: string) => (await api("POST", `/api/groups/${room}/tasks`, { title })).body.task.threadId as string;
    const send = (threadId: string, responderId: string, text: string, n: number) => api("POST", `/api/groups/${room}/messages`, { text, threadId, sendId: `stop-${threadId}-${n}`, responderId });
    const works = async (threadId: string) => Boolean(((await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room).workingThreads ?? {})[threadId]);
    const replies = async (threadId: string) => (await messages(threadId)).filter(row => row.role === "bot" && row.kind === "text").length;
    const a = await lane("A"), b = await lane("B");
    for (const [threadId, id, text] of [[a, one.id, "HOLDTURN one"], [b, two.id, "HOLDTURN two"]] as const) {
      const sent = await send(threadId, id, text, 1);
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    }
    expect(await until(async () => existsSync(file(`held-${lanes}`)) && existsSync(file(`held-${lanes + 1}`)) && await works(a) && await works(b), 20_000)).toBe(true);
    if (unsure) for (const threadId of [a, b]) writeFileSync(file(`unsure-${threadId}`), "");
    const answer = press === "Stop all" ? await api("POST", `/api/groups/${room}/project/control/stop`, {}) : await api("POST", `/api/groups/${room}/interrupt`, { threadId: a });
    const freeA = await until(async () => !await works(a), 12_000), runsB = await works(b);
    if (press === "Stop all") await api("POST", `/api/groups/${room}/project/control/resume`, {});
    if (press !== "Stop all") await api("POST", `/api/groups/${room}/interrupt`, { threadId: b });
    const freeB = await until(async () => !await works(b), 12_000);
    for (const threadId of [a, b]) rmSync(file(`unsure-${threadId}`), { force: true });
    for (const n of [lanes, lanes + 1]) writeFileSync(file(`gate-${n}`), "");
    const next = await Promise.all(([[a, one.id], [b, two.id]] as const).map(async ([threadId, id]) => {
      const was = await replies(threadId), sent = await send(threadId, id, "hello", 2);
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      return until(async () => await replies(threadId) > was, 15_000);
    }));
    expect({ freeA, runsB, freeB, next }).toEqual({ freeA: true, runsB: press !== "Stop all", freeB: true, next: [true, true] });
    if (!unsure) expect(answer.status).toBe(200);
  }, 110_000);
});
