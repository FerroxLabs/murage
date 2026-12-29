// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, secret: string;
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(fixture.info.url + path, { method, headers: {
    "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json",
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
async function ok(method: string, path: string, body?: unknown) {
  const res = await api(method, path, body);
  expect(res.status, path + " " + res.body?.error).toBe(method === "POST" && !path.endsWith("respond") ? 201 : 200);
  return res.body;
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: `
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { join } = path; process.env.MURAGE_HOST_CONSENT_WAIT_MS = "1000";
    const data = process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
    const dataDir = fs.realpathSync(data);
    ${fakeHostDescriptorSource({ driverSource: "throw Error('Screen access was never granted')", driverEnv: {} })}
    const cli = join(data, 'local.mjs');
    fs.writeFileSync(cli, '#!' + process.execPath + '\\nawait import(' + JSON.stringify(${JSON.stringify(new URL("./testing/fake-codex-app-server.ts", import.meta.url).href)}) + ');', {mode:0o755});
    const configPath = join(data, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.newBots = {permissionLevel: 'ask'};
    config.instances.local = { driver: 'codex', config: { cli }, environment: {
      FAKE_CODEX_VERSION: 'codex-cli 0.163.0', FAKE_CODEX_NO_WEB_SEARCH: '1',
      FAKE_CODEX_LIMIT_TEXT: "You've hit your usage limit. Try again in 4 seconds.",
      FAKE_CODEX_DUMP: join(data, 'codex.json'), FAKE_CODEX_MODE_FILE: join(data, 'mode'),
      FAKE_CODEX_MCP_SERVER: 'computer', FAKE_CODEX_MCP_TOOL: 'health_report',
      FAKE_CODEX_TOOLS: JSON.stringify([{ kind: 'shell', id: 'check', command: 'python --version' }]),
    }};
    fs.writeFileSync(configPath, JSON.stringify(config));
  ` });
  secret = (await api("GET", "/api/desktop-secret")).body.secret;
}, 90_000);
afterAll(async () => { await fixture?.close(); });

const runs = async (id: string) => (await ok("GET", "/api/routines")).runs.filter((r: any) => r.routineId === id);
async function run(id: string, schedule = false) {
  const prior = await runs(id);
  const prev = prior.map((r: any) => r.id);
  if (!schedule && prior.length) await new Promise(resolve => setTimeout(resolve, Math.max(0, prior[0].createdAt + 1001 - Date.now())));
  if (schedule) await ok("PATCH", "/api/routines/" + id, { enabled: true, schedule: { type: "once", at: (await ok("GET", "/api/routines")).routines.find((r: any) => r.id === id).createdAt } });
  else await ok("POST", "/api/routines/" + id + "/run");
  return waitForRun(id, prev, schedule);
}
async function waitForRun(id: string, prev: string[], schedule = false) {
  let active: any, card: any;
  await expect.poll(async () => {
    active = (await runs(id)).find((r: any) => !prev.includes(r.id));
    if (!active?.threadId) return false;
    const { messages } = await ok("GET", "/api/threads/" + active.threadId + "/messages?limit=100");
    card = messages.find((m: any) => m.card?.requestHandle && !m.card.answered)?.card;
    return !!card || ["completed", "failed"].includes(active.status);
  }, { timeout: 35_000, interval: 200 }).toBe(true);
  expect(active.triggerSource).toBe(schedule ? "schedule" : "manual");

  return { threadId: active.threadId, card, status: active.status };
}
function checkHook(verdict: "allow" | "deny") {
  const { hookLog } = JSON.parse(readFileSync(join(fixture.info.dataDir, "codex.json"), "utf8"));
  expect(hookLog.at(-1)).toMatchObject({ id: "check", verdict });
}
async function finish(id: string, threadId: string, card: any, action = "allow") {
  await ok("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action });
  await expect.poll(async () => (await runs(id))[0].status, {timeout: 20_000}).toBe("completed");
}
async function createRoutine(computer: "off" | null) {
  const { bot } = await ok("POST", "/api/bots", { name: "Assistant", modelSelection: { instanceId: "local", model: "fake-model" } });
  const botPath = "/api/bots/" + bot.id;
  await ok("PATCH", botPath, { computer, browser: false, composio: false, autoReview: "off", autoApprove: false });
  const { routine: { id, botId } } = await ok("POST", "/api/routines", {
    botId: bot.id, name: "Report", prompt: "Prepare report", enabled: false, permissionMode: "ask",
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() },
  });
  return { id, botId };
}
async function setFull(id: string, botId: string) {
  const raised = await raiseLevel(api, botId, {
    fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, hostComputerConsent: "ask",
  }, { conversations: false });
  expect(raised.status).toBe(200);
  await ok("PATCH", "/api/routines/" + id, { permissionMode: "full" });
}
async function checkApproval(threadId: string, mode: "auto" | "full") {
  checkHook("allow");
  await expect.poll(async () => {
    const { decisions } = await ok("GET", "/api/decisions");
    return decisions.findLast((d: any) => d.threadId === threadId && d.decision === "auto-approved")?.source;
  }).toBe(mode === "full" ? "full-access" : "auto-mode");
}
// A readable command isolates the run's level from the separate script reader.
it.each([
  ["auto", false], ["auto", true], ["full", false], ["full", true],
] as const)("next %s run uses saved level in the same Ask conversation (schedule=%s)", async (mode, schedule) => {
  const { id, botId } = await createRoutine("off");
  const botPath = "/api/bots/" + botId;
  const first = await run(id);
  expect(first.card?.why?.key, JSON.stringify(first)).toBe("ux.l1.why.askRoutine");
  await finish(id, first.threadId, first.card);
  const routinePath = "/api/routines/" + id;
  const sheet = async () => {
    const { routineSheetModel } = await import("../src/lib/" + "routine-sheet-model.ts");
    const current = (await ok("GET", "/api/routines")).routines.find((r: any) => r.id === id);
    expect(current).toMatchObject({ permissionMode: mode, permissionExplicit: true, enabled: false });
    return routineSheetModel(current, [], (await ok("GET", "/api/bots")).bots, [], Date.now()).level;
  };
  await ok("PATCH", routinePath, { permissionMode: "auto" });
  if (mode === "auto") {
    expect((await sheet()).text).toBe("Its own level (Ask)");
    await ok("PATCH", botPath, { autoApprove: true, settingsScope: "defaults" });
  } else {
    expect((await raiseLevel(api, botId, { fullAccess: true, acknowledgeFullAccess: true }, { conversations: false })).status).toBe(200);
    await ok("PATCH", routinePath, { permissionMode: mode });
  }
  expect((await sheet()).mode).toBe(mode);
  const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8"));
  const task = (saved.bots ?? saved).find((b: any) => b.id === botId).tasks.find((t: any) => t.threadId === first.threadId);
  expect(task.autoApprove).toBeFalsy();
  const next = await run(id, schedule);
  expect(next).toEqual({ threadId: first.threadId, card: undefined, status: "completed" });
  await checkApproval(first.threadId, mode);
}, 90_000);

it.each(["raise both", "raise routine", "lower routine", "lower bot"] as const)("%s while screen consent outlives the turn and the same run uses Ask", async change => {
  const { id, botId } = await createRoutine(null);
  if (change !== "raise both") await setFull(id, botId);
  if (change === "raise routine") await ok("PATCH", "/api/routines/" + id, { permissionMode: "ask" });
  const mode = join(fixture.info.dataDir, "mode");
  writeFileSync(mode, "mounted-tool");
  const first = await run(id);
  expect(first.card?.tool, first.status).toBe("local_computer_consent");
  const runId = (await runs(id))[0].id;
  await expect.poll(async () => (await runs(id))[0].status, { timeout: 20_000 }).toBe("needs-you");
  writeFileSync(mode, "happy");
  if (change.startsWith("raise")) await setFull(id, botId);
  else if (change === "lower bot") await ok("PATCH", "/api/bots/" + botId, { autoApprove: false, settingsScope: "defaults" });
  else await ok("PATCH", "/api/routines/" + id, { permissionMode: "ask" });
  await ok("POST", "/api/threads/" + first.threadId + "/respond", { requestHandle: first.card.requestHandle, action: "deny" });
  const resumed = await waitForRun(id, []);
  expect((await runs(id))[0].id).toBe(runId);
  expect(resumed.card?.why?.key, resumed.status).toBe("ux.l1.why.askRoutine");
  await finish(id, first.threadId, resumed.card, "deny");
  checkHook("deny");
  if (change.startsWith("raise")) {
    expect(await run(id)).toEqual({ threadId: first.threadId, card: undefined, status: "completed" });
    expect((await runs(id))[0].id).not.toBe(runId);
    await checkApproval(first.threadId, "full");
  }
}, 90_000);

it.each([false, true])("a run waiting for a usage reset keeps Ask after a raise (restart=%s)", async restart => {
  const { id, botId } = await createRoutine("off");
  const mode = join(fixture.info.dataDir, "mode");
  writeFileSync(mode, "limit-text");
  await ok("POST", "/api/routines/" + id + "/run");
  await expect.poll(async () => (await runs(id))[0]?.limitWait?.n, { timeout: 20_000 }).toBe(1);
  const waiting = (await runs(id))[0];
  writeFileSync(mode, "happy");
  await setFull(id, botId);
  if (restart) {
    await fixture.restart();
    secret = (await api("GET", "/api/desktop-secret")).body.secret;
  }
  const retried = await waitForRun(id, []);
  expect((await runs(id))[0].id).toBe(waiting.id);
  expect(retried.card?.why?.key, retried.status).toBe("ux.l1.why.askRoutine");
  await finish(id, waiting.threadId, retried.card, "deny");
  checkHook("deny");
}, 90_000);
