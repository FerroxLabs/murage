// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-retiredmodels through the real server (fake ACP engine, the typed-stop-api.test.ts boot). S7H: PATCH /api/bots/:id onto a model
// Anthropic retired saves the replacement in bots.json and serves it. S4B: a retired id that reaches a turn from a record the roster write
// never sees (a limit failover row's restore point, limit-failovers.json) is not sent: the engine is switched to the replacement and the
// chat says so. Both fail on the base (the retired id is stored and sent there).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const RETIRED = "claude-sonnet-4-5-20250929";
const REPLACEMENT = "claude-sonnet-5-5";
const INSTANCE = "acpRetired";

let base: string;
let port: number;
let desktopHeaders: Record<string, string>;
let child: ChildProcess | undefined;
let home: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** Every request the engine received, whole (FAKE_ACP_RPC_FULL_LOG). */
const rpc = (): Array<{ method: string; params: any }> => {
  const log = join(home, "rpc-full.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
function findFile(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory()) { const found = findFile(path, name); if (found) return found; }
  }
  return undefined;
}
const botsFile = () => findFile(join(home, ".murage"), "bots.json")!;
const onDisk = (botId: string) => (JSON.parse(readFileSync(botsFile(), "utf8")) as Array<Record<string, any>>).find((row) => row.id === botId)!;

async function boot(): Promise<void> {
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  const instances = { [INSTANCE]: {
    driver: "customAcp",
    environment: { FAKE_ACP_RPC_FULL_LOG: join(home, "rpc-full.log"), FAKE_ACP_UNIQUE_SESSIONS: "1", FAKE_ACP_MODELS: `fake-acp-model,${RETIRED},${REPLACEMENT}` },
    config: { cli: FAKE_ACP, fullAuto: false },
  } };
  const configFile = join(home, ".murage", "config.json");
  if (!existsSync(configFile)) writeFileSync(configFile, JSON.stringify({ engineDiscovery: "explicit", instances }));
  stderr = "";
  child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", "data:text/javascript," + encodeURIComponent(`const { customAcpSupport: localFixtureHost } = await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)}); localFixtureHost.fluxReach = () => "elsewhere";`), join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home,
      USERPROFILE: home,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
      MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => (stderr += c));
  child.stdout!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${url}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
async function stop(): Promise<void> {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
}

posixOnly("retired Anthropic models through the server (fake ACP engine)", () => {
  let bot: { id: string; threadId: string };

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-retired-models-"));
    await boot();
    const created = await request("POST", "/api/bots", { name: "Retired fixture", modelSelection: { instanceId: INSTANCE, model: "fake-acp-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    bot = created.body.bot;
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await stop();
    await removeTempDir(home);
  });

  it("S7H: PATCH /api/bots/:id onto a retired model saves the replacement in bots.json and serves it", async () => {
    const patched = await request("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: INSTANCE, model: RETIRED } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    // on disk first: the roster write is coalesced, so wait for the write that carries this PATCH (the model moves off the one it had)
    await expect.poll(() => onDisk(bot.id).modelSelection?.model, { timeout: 10_000 }).not.toBe("fake-acp-model");
    expect(onDisk(bot.id).modelSelection.model).toBe(REPLACEMENT);
    const served = (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id);
    expect(served.modelSelection.model).toBe(REPLACEMENT);
  }, 60_000);

  it("S4B: a retired restore point reaching a turn (limit failover row) is never sent; the engine gets the replacement and the chat says so", async () => {
    // put the bot back on a served model, then stop the server and give its chat an applied limit failover whose reset has passed and whose
    // restore point (`was`) is the retired id: the next turn restores the chat to it (turn-selection.ts step 2), a record no roster write touched
    expect((await request("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: INSTANCE, model: "fake-acp-model" } })).status).toBe(200);
    await expect.poll(() => onDisk(bot.id).modelSelection?.model, { timeout: 10_000 }).toBe("fake-acp-model");
    await stop();
    const records = JSON.parse(readFileSync(botsFile(), "utf8")) as Array<Record<string, any>>;
    const record = records.find((row) => row.id === bot.id)!;
    const task = (record.tasks as Array<Record<string, any>>).find((row) => row.threadId === bot.threadId)!;
    const backup = { instanceId: INSTANCE, model: "fake-acp-model" };
    task.modelSelection = backup;
    task.limitFailover = "row-retired-fixture";
    writeFileSync(botsFile(), JSON.stringify(records));
    const now = Date.now();
    writeFileSync(join(dirname(botsFile()), "limit-failovers.json"), JSON.stringify([{
      rowId: "row-retired-fixture", state: "applied", botId: bot.id, threadId: bot.threadId,
      from: { instanceId: INSTANCE, model: RETIRED }, was: { instanceId: INSTANCE, model: RETIRED }, to: backup,
      resetsAt: now - 60_000, at: now - 3_600_000, sourceMessageId: "msg-fixture", resendSendId: "resendfixture0000000000000000000", hop: 1, updatedAt: now - 3_600_000, wasChecked: true,
    }]));
    await boot();

    const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Count the invoices" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => rpc().filter((r) => r.method === "session/prompt").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    // the engine is switched to the replacement, never asked for the retired id (soft: a base run reaches the notice assertion too)
    const calls = rpc();
    const prompt = calls.find(r => r.method === "session/prompt")!;
    const switches = calls.filter(r => r.method === "session/set_model" || (r.method === "session/set_config_option" && r.params.configId === "model"));
    const model = (r: typeof prompt) => r.method === "session/set_model" ? r.params.modelId : r.params.value;
    const inTurn = (r: typeof prompt) => r.params.sessionId === prompt.params.sessionId;
    const trace = switches.map(r => `${inTurn(r) ? "turn" : "discovery"}=${model(r)}`).join(", ");
    expect.soft(switches.map(model), trace).not.toContain(RETIRED);
    // A discovery probe of the replacement cannot vouch for the chat's own selection.
    expect.soft(switches.filter(inTurn).map(model), trace).toEqual([REPLACEMENT]);
    // and the chat says why (the notice is written before the engine is handed the turn, so it is there once the prompt arrived)
    expect.soft((await messages(bot.threadId)).some((m) => m.text === `Anthropic retired ${RETIRED}; this bot now uses ${REPLACEMENT}. Change it in Settings if you prefer another model.`)).toBe(true);
  }, 90_000);
});
