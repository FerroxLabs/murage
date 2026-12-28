// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A chat whose own model is switched off runs on its bot's model instead. An engine without a login cannot help there, unless the bot's
// model is a local or own one: that needs no login. Real server, real routes, in-process fixture engines.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { wiring } from "./decision-wiring/fixture.ts";
import { needsEngineLogin } from "./limit-backup.ts";
import { healedLine } from "./turn-selection.ts";

let fixture: VerificationServer, headers: Record<string, string> = {}, connection: { id: string; revision: string };
const KEY = "sk-ant-FAKE_SIGNED_OUT_KEY_ONLY";
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const turns = (threadId: string): any[] => { try { return readFileSync(join(fixture.info.dataDir, "ask", "dump.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.threadId === threadId); } catch { return []; } };
const lines = async (threadId: string) => JSON.stringify((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages);

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "" }, undefined, { instrumentationSource: `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.anthropic.com/v1/models")) return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude-fixture-5", display_name: "Fixture", type: "model" }], has_more: false })));
      if (url.startsWith("https://")) throw new Error("External network blocked in this fixture: " + url);
      return originalFetch(input, init);
    };
    const fs = await import('node:fs'); const path = await import('node:path');
    const dir = path.join(process.env.MURAGE_DATA_DIR, 'ask'); fs.mkdirSync(dir, { recursive: true });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ask-driver.ts")).href)});
    // both engines have no login; only the first one's model is a local one
    for (const [kind, custom] of [['signedOutLocal', true], ['signedOutPlan', false]]) {
      const base = makeAskDriver(kind);
      const models = { default: 'ask-1', options: [{ id: 'ask-1', label: 'Ask one', ...(custom ? { custom: true } : {}) }] };
      BUILT_IN_DRIVERS.push({ ...base, models, create: async (input) => {
        const instance = await base.create(input);
        return Object.defineProperties(instance, { models: { value: models }, snapshot: { value: async () => ({ state: 'available', version: '0', authenticated: false }) } });
      } });
    }
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const id of ['signedOutLocal', 'signedOutPlan']) cfg.instances[id] = { driver: id, displayName: id, environment: { FAKE_ASK_DIR: dir } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  const created = await api("POST", "/api/provider-connections/mutate", { action: "create", preset: "anthropic", label: "Signed out fixture", key: KEY });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  connection = created.body.connections.find((row: any) => row.label === "Signed out fixture");
  expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A bot on `instanceId`, its chat on the connection's model. */
async function pinned(name: string, instanceId: string) {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  const patched = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "verification", model: "claude-fixture-5", connectionId: connection.id } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return bot;
}

it.skipIf(process.platform === "win32")("a chat whose own model is off runs on its bot's local model without the engine's login, and not on a model that needs one", async () => {
  const local = await pinned("Local model", "signedOutLocal"), plan = await pinned("Plan model", "signedOutPlan");
  const row = (await api("GET", "/api/provider-connections")).body.connections.find((item: any) => item.id === connection.id);
  expect((await api("POST", "/api/provider-connections/mutate", { action: "update", id: connection.id, revision: row.revision, enabled: false })).status).toBe(200);
  // both engines are read as signed out before a message is sent
  await expect.poll(async () => (await api("GET", "/api/instances")).body.instances.filter((item: any) => /^signedOut/.test(item.instanceId)).map((item: any) => item.snapshot.authenticated), { timeout: 20_000 }).toEqual([false, false]);
  for (const bot of [plan, local]) await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "does it answer" });
  await expect.poll(() => turns(local.threadId).length, { timeout: 20_000 }).toBe(1);
  expect(await lines(local.threadId)).toContain(healedLine("Local model"));
  expect(turns(plan.threadId)).toEqual([]);
  expect(await lines(plan.threadId)).not.toContain(healedLine("Plan model"));
}, 60_000);

describe("whether an engine counts as signed out", () => {
  const signedOut = (cloudHome: boolean, custom = false) => (wiring(["engineKnownSignedOut"], {
    isCloudHome: () => cloudHome,
    registry: { scanReading: () => ({ rows: [{ instanceId: "e", authenticated: false }] }), get: () => ({ models: { default: "m", options: [{ id: "m", label: "M", ...(custom ? { custom: true } : {}) }] } }) },
    needsEngineLogin,
  }) as any).engineKnownSignedOut({ instanceId: "e", model: "m" });
  it("on a Cloud home it is unknown: there each bot has a sign-in of its own, which the scan of the engines does not read", () => {
    expect([signedOut(false), signedOut(true), signedOut(false, true)]).toEqual([true, false, false]);
  });
});
