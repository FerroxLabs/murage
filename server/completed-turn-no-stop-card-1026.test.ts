// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-stopcard: a SUCCESSFUL Fuigo answer is never followed by the "engine did not confirm it stopped" card
// (PROVIDER_STOP_UNCONFIRMED_LINE). That card belongs to a Stop that was asked for and whose engine really did not exit
// (reportUnconfirmedDirectStop, server/index.ts). Here nobody presses Stop: the fake Fuigo engine answers the prompt and then
// exits on its own 50 ms or 500 ms later (fake-acp-cli.ts FAKE_ACP_MODE=fuigo-script, `exit` step), the order a Cloud home
// showed (MC63 canary1 2026-12-17 21:10Z: reply delivered, then the card). Two turns per conversation, the whole ACP stop
// budget (5 s grace + 5 s close) waited out after each, so a card posted by the bounded teardown wait would be on screen.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";

import { PROVIDER_STOP_UNCONFIRMED_LINE } from "../shared/engine-close-copy.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const ANSWER = "Hello, I am here and ready to help.";
/** Past the ACP turn teardown budget (ACP_CANCEL_GRACE_MS 5 s + PROVIDER_CLOSE_DEADLINE_MS 5 s), plus slack. */
const PAST_TEARDOWN_BUDGET_MS = 11_500;

/** How long after its answer each instance's engine exits by itself. */
const EXIT_AFTER_MS: Record<string, number> = { exits50: 50, exits500: 500, exits50NoReap: 50, exits500NoReap: 500 };
/** Instances whose engine exits without stopping its own MCP servers first (FAKE_ACP_MCP_NO_REAP, fake-acp-cli.ts). */
const NO_REAP = new Set(["exits50NoReap", "exits500NoReap"]);

interface Server { child: ChildProcess; base: string; headers: Record<string, string>; log: { text: string } }

async function bootServer(home: string, port: number, features: Record<string, unknown> = {}): Promise<Server> {
  const base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  const instances = Object.fromEntries(Object.entries(EXIT_AFTER_MS).map(([name, ms]) => [name, {
    driver: "fuigoAgent",
    environment: {
      FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", ...(NO_REAP.has(name) ? { FAKE_ACP_MCP_NO_REAP: "1" } : {}),
      FAKE_ACP_SCRIPT: JSON.stringify([
        { at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } } },
        { at: 20, result: { stopReason: "end_turn" } },
        { at: 20 + ms, exit: 0 },
      ]),
    },
    config: { cli: FAKE_ACP, fullAuto: false },
  }]));
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances, features }));
  const log = { text: "" };
  const child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => (log.text += c));
  child.stdout!.on("data", (c) => (log.text += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. log:\n${log.text}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  return { child, base, log, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The shipped default (warm reuse off) and the grokwarm flag on (features.warmAcpReuse, warm-acp-reuse-flag.ts). */
const FEATURES: Array<[string, Record<string, unknown>]> = [["warm reuse off", {}], ["warm reuse on", { warmAcpReuse: true }]];

posixOnly.each(FEATURES)("a completed Fuigo turn whose engine exits by itself shows no stop-unconfirmed card (real server, fake Fuigo, %s)", (_label, features) => {
  let server: Server;
  let home: string;
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-completed-no-card-"));
    server = await bootServer(home, await freePortBlock([0, 1]), features);
  }, 40_000);
  afterAll(async () => {
    await waitForExit(server.child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${server.base}${path}`, { method, headers: { ...server.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
  const busy = async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy;

  it.each(Object.keys(EXIT_AFTER_MS))("%s: two answered turns, no error card after either", async (instance) => {
    onTestFailed(() => console.log(`server log (${instance}):\n${server.log.text.split("\n").filter((l) => /acp |\[stop|\[turn|direct|teardown/.test(l)).join("\n").slice(-20_000)}`));
    const created = await request("POST", "/api/bots", { name: `Completed ${instance}`, modelSelection: { instanceId: instance, model: "fake-acp-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    for (let turn = 1; turn <= 2; turn++) {
      expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Hello, this is turn ${turn}. Please answer with one short sentence.` })).status).toBe(202);
      await expect.poll(async () => (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.kind === "text" && String(m.text).includes(ANSWER)).length, { timeout: 30_000 }).toBe(turn);
      await expect.poll(() => busy(bot.id), { timeout: PAST_TEARDOWN_BUDGET_MS + 5_000 }).toBe(false);
      await sleep(PAST_TEARDOWN_BUDGET_MS);
      const cards = (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.kind === "activity" && /^error: /.test(String(m.tool?.name ?? "")));
      expect(cards.map((m) => m.tool.name), `turn ${turn}: an answered turn with no Stop was followed by an error card`).not.toContain(PROVIDER_STOP_UNCONFIRMED_LINE);
      expect(cards.map((m) => m.tool.name), `turn ${turn}: no error card of any kind`).toEqual([]);
    }
  }, 120_000);
});
