// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F2 (1.0.4, fix/104-routines-gate) through the real server (designs/F2-ROUTINES-104.md r3.1, tests 4, 13 and 14):
// Run now on a closed project is refused with the project copy, and a routine run whose bot is switched to the
// Cloud VM engine while its turn is being set up is refused at the engine the turn resolves, never sent to the VM.
// The hold is a load hook on server/store.ts: Store.prepareThread waits while a file exists (the one await in
// startTurn before the bot is reread and its engine resolved).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const PROJECT_CLOSED = "This project is closed. Reopen it to run its routines.";
const CLOUD = "Cloud runs will be available when Cloud approvals are supported. Run this routine on this computer for now.";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const makeBot = async (name: string) => {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return made.body.bot as { id: string; threadId: string };
};
const runOf = async (id: string) => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);

it("two windows retry a failed run once across a spending hold and restart", async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_MODE: "api-error" }, instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const { registerHooks } = await import("node:module");
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/server/index.ts")) return loaded;
      const anchor = "spendHold: run => {";
      return { ...loaded, source: String(loaded.source).replace(anchor, anchor +
        ' if (globalThis.hold()) return "Flux work waits";') };
    } });
    globalThis.hold = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "hold"));
  ` });
  try {
    const login = async () => {
      const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    };
    await login();
    model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = await makeBot("Reporter");
    const { routine } = (await api("POST", "/api/routines", { botId: bot.id, name: "Daily report", prompt: "Write today's report",
      schedule: { type: "once", at: Date.now() + 86_400_000 } })).body;
    const path = "/api/routines/" + routine.id + "/run";
    const { run } = (await api("POST", path)).body;
    await expect.poll(async () => (await runOf(run.id))?.status, { timeout: 30_000 }).toBe("failed");
    const failed = await runOf(run.id);
    const hold = join(fixture.info.dataDir, "hold");
    writeFileSync(hold, "");
    const retry = () => api("POST", path + "?retryOf=" + failed.id);
    const [one, two] = await Promise.all([retry(), retry()]);
    expect(one.status).toBe(201);
    expect(two.body.run.id).toBe(one.body.run.id);
    const child = one.body.run.id;
    expect(child).not.toBe(failed.id);
    const messages = (await api("GET", "/api/threads/" + failed.threadId + "/messages?limit=100")).body.messages;
    expect(messages.find((m: any) => m.routineRunPrompt)?.routineRunPrompt.runId).toBe(failed.id);
    await expect.poll(async () => (await runOf(child))?.spendWait, { timeout: 10_000 }).toBe("Flux work waits");
    expect((await api("POST", path + "?retryOf=" + child)).status).toBe(409);
    await fixture.restart();
    await login();
    expect((await retry()).body.run).toMatchObject({ id: child, status: "queued" });
    rmSync(hold);
    await expect.poll(async () => (await runOf(child))?.status, { timeout: 30_000 }).toBe("failed");
    expect((await retry()).body.run).toMatchObject({ id: child, status: "failed" });
    expect((await api("GET", "/api/routines")).body.runs.filter((r: any) => r.routineId === routine.id)).toHaveLength(2);
    expect((await api("DELETE", "/api/routine-runs/" + child)).status).toBe(200);
    expect((await retry()).status).toBe(409);
  } finally { await fixture.close(); }
}, 120_000);

it("a stale reconnect retry cannot queue an edited routine", async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_MODE: "api-error" } });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const original = { name: "Morning", prompt: "Read the report", botId: (await makeBot("Reader")).id };
    const { routine } = (await api("POST", "/api/routines", { ...original, deliverTo: "list",
      schedule: { type: "once", at: Date.now() + 86_400_000 } })).body;
    const path = "/api/routines/" + routine.id;
    const { run } = (await api("POST", path + "/run")).body;
    await expect.poll(async () => (await runOf(run.id))?.status, { timeout: 30_000 }).toBe("failed");
    for (const edit of [{ name: "Evening" }, { prompt: "Share the report" }, { botId: (await makeBot("Writer")).id }]) {
      expect((await api("PATCH", path, { ...original, ...edit })).status).toBe(200);
      const retry = await api("POST", path + "/run?retryOf=" + run.id);
      const history = (await api("GET", "/api/routines")).body.runs;
      expect({ status: retry.status, queued: history.some((r: { routineId: string; id: string }) =>
        r.routineId === routine.id && r.id !== run.id) }, JSON.stringify(edit)).toEqual({ status: 409, queued: false });
    }
  } finally { await fixture.close(); }
}, 120_000);

posixOnly("F2 routine gates through the real server", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const tmp=path.join(process.env.MURAGE_DATA_DIR,'tmp');fs.mkdirSync(tmp,{recursive:true});
      globalThis.__f2Hold=async(threadId)=>{
        const hold=path.join(tmp,'f2-hold');if(!fs.existsSync(hold))return;
        fs.appendFileSync(path.join(tmp,'f2-entered'),threadId+'\\n');
        while(fs.existsSync(hold))await new Promise(resolve=>setTimeout(resolve,25));
      };
      const { registerHooks } = await import('node:module');
      registerHooks({ load(url, context, nextLoad) {
        if(!url.endsWith('/server/store.ts'))return nextLoad(url, context);
        const source=fs.readFileSync(new URL(url),'utf8');
        const anchor='prepareThread(threadId: string): Promise<void> {\\n    return prepareThreadRows(threadId);';
        if(!source.includes(anchor))throw new Error('prepareThread fixture anchor changed');
        return { format:'module-typescript', shortCircuit:true, source: source.replace(anchor,'prepareThread(threadId: string): Promise<void> {\\n    return (globalThis as any).__f2Hold(threadId).then(() => prepareThreadRows(threadId));') };
      } });
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      // The Computer engine: the whole agent runs on the owner's cloud box (no Box key here, so it is never reached).
      cfg.instances.box={driver:'boxAgent',displayName:'Computer fixture',config:{}};
      cfg.features={...(cfg.features??{}),projectsAutonomy:false};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("4: Run now on a closed project answers 409 with the project copy and creates no run", async () => {
    const member = await makeBot("Project member");
    const made = await api("POST", "/api/projects", { clientId: "f2-closed", purpose: "Closed routines", mode: "bots", members: [member.id], leadBotId: null });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const routine = await api("POST", "/api/routines", { botId: member.id, target: "room-goal", groupId: made.body.group.id, name: "Room check", prompt: "Check the project",
      enabled: false, schedule: { type: "once", at: Date.now() + 86_400_000 } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    expect((await api("POST", `/api/groups/${made.body.group.id}/project/close`, {})).status).toBe(200);
    expect(await api("GET", `/api/groups/${made.body.group.id}/project`)).toMatchObject({ status: 200, body: { lifecycle: "closed" } });
    const before = (await api("GET", "/api/routines")).body.runs.length;
    expect(await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).toEqual({ status: 409, body: { error: PROJECT_CLOSED } });
    expect((await api("GET", "/api/routines")).body.runs.length).toBe(before);
  }, 60_000);

  it("13: a bot switched to the Cloud VM engine while its routine turn is set up is refused there, never sent to the VM", async () => {
    const bot = await makeBot("Switched lead");
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: "Race check", prompt: "race check on this computer", enabled: false,
      schedule: { type: "once", at: Date.now() + 86_400_000 } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    const tmp = join(fixture.info.dataDir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const hold = join(tmp, "f2-hold"), entered = join(tmp, "f2-entered");
    rmSync(entered, { force: true });
    writeFileSync(hold, "");
    try {
      const started = await api("POST", `/api/routines/${routine.body.routine.id}/run`, {});
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      await expect.poll(() => existsSync(entered) && readFileSync(entered, "utf8").trim().length > 0, { timeout: 30_000 }).toBe(true);
      const switched = await api("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", modelSelection: { instanceId: "box", model: "claude-fable-5" } });
      expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    } finally { rmSync(hold, { force: true }); }
    const runId = (await api("GET", "/api/routines")).body.runs.find((run: any) => run.routineId === routine.body.routine.id).id;
    await expect.poll(async () => (await runOf(runId))?.status, { timeout: 30_000 }).toBe("failed");
    expect((await runOf(runId)).error).toBe(CLOUD);
    // 14 (guard): the owner's own chat on a Cloud VM bot is not an automation and still starts
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "owner asks the box", threadId: bot.threadId })).status).toBe(202);
  }, 90_000);
});

describe("Routine tool startup", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const path=await import("node:path"), tmp=process.env.MURAGE_DATA_DIR;
      process.env.FAKE_CLAUDE_INPUT_LOG=path.join(tmp,"engine-input");
      process.env.MURAGE_MCP_REQUIRED_WAIT_MS="800";
      process.env.FAKE_CLAUDE_MCP_READY_MS=JSON.stringify({agents:1500});
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["delete", "pause", "resume", "stop", "keep", "project", "room"])("tool wait before submission: %s", async action => {
    const bot = await makeBot("Report bot");
    const group = action === "project"
      ? (await api("POST", "/api/projects", { clientId: "wait-project", purpose: "Reports", mode: "bots", members: [bot.id], leadBotId: bot.id })).body.group
      : action === "room" ? (await api("POST", "/api/groups", { name: "Reports", memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group : undefined;
    const { routine } = (await api("POST", "/api/routines", { botId: bot.id, name: "Report", prompt: "Write a report",
      ...(group ? { target: "room-goal", groupId: group.id } : {}),
      schedule: { type: "once", at: Date.now() + 86_400_000 } })).body;
    if (action === "room" || action === "project") expect(group?.id).toBeTruthy();
    const path = "/api/routines/" + routine.id;
    const frames = () => {
      const file = join(fixture.info.dataDir, "engine-input");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    };
    const before = frames().length;
    const { run } = (await api("POST", path + "/run")).body;
    await expect.poll(() => frames().slice(before).filter(f => f.request?.subtype === "mcp_status").length, { timeout: 30_000 }).toBeGreaterThan(1);
    const waiting = await runOf(run.id);
    expect(waiting.status).toBe(action === "project" ? "completed" : "running");
    if (action === "delete" || group) expect((await api("DELETE", path)).status).toBe(200);
    if (action === "pause" || action === "resume") expect((await api("PATCH", path, { enabled: false })).status).toBe(200);
    if (action === "resume") expect((await api("PATCH", path, { enabled: true })).status).toBe(200);
    if (action === "stop") expect((await api("POST", "/api/routine-runs/" + run.id + "/cancel")).status).toBe(200);
    await expect.poll(async () => (await runOf(run.id))?.status, { timeout: 30_000 }).toMatch(/^(cancelled|completed|failed)$/);
    await expect.poll(async () => {
      const fleet = (await api("GET", "/api/bots?messages=0")).body;
      const owner = group ? fleet.groups.find((g: any) => g.id === group.id) : fleet.bots.find((b: any) => b.id === bot.id);
      if (group) return Boolean(owner.working || owner.busyBotId);
      return owner.tasks.find((t: any) => t.threadId === waiting.threadId)?.busy;
    }, { timeout: 30_000 }).not.toBe(true);
    const prompts = frames().slice(before).filter(f => f.type === "user");
    expect(prompts).toHaveLength(action === "keep" ? 1 : 0);
  }, 60_000);
});
