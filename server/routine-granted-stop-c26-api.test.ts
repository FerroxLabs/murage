import { powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// c26 (audit row 12, auto-approve.ts findingCover): a stop-line delete the owner
// already granted with the bot's "Always allow" runs in the owner's own
// scheduled routine with no card; a webhook run of the same bot keeps the card.
// Real HTTP, real routine scheduler and webhook route, the fake ACP agent asking
// to delete outside its folder (the stop line) on every turn.
//
// HEADLESS ONLY: a throwaway temp HOME and a probed port, clear of 8799.
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { sessionBoundAcpPermissionEnvironment } from "./testing/acp-permission-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const DELETE_OUTSIDE = "rm -rf ~/Documents/old";

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const api = (method: string, path: string, body?: unknown) => request(method, path, body);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const botState = async (botId: string) => (await desktopApi("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId);
const threadMessages = async (threadId: string) => ((await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
// every card the thread shows, answerable or held (an unattended-block card is a card too)
const cards = (messages: any[]) => messages.filter((m) => m.kind === "options" && m.card);
const liveCard = async (threadId: string) => cards(await threadMessages(threadId)).find((m) => m.card.requestHandle && m.card.answered === undefined) ?? null;
const runs = async () => (await api("GET", "/api/routines")).body.runs as any[];

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A bot on Auto whose owner answered its stop-line card with the bot's own "Always allow". */
async function grantedBot(name: string) {
  const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId: "deleter", model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoApprove: true })).status).toBe(200);
  expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "clear the old folder" })).status).toBe(202);
  const card = await poll(() => liveCard(bot.threadId), 20_000);
  expect(card, `no owner card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
  const key = card.card.allowKey as string;
  expect(key).toBe(`stop:delete:${join(home, "Documents", "old").replaceAll("\\", "/").replace(/^([a-z]:)/i, "/$1")}`);
  expect((await desktopApi("POST", `/api/bots/${bot.id}/always-allow`, { answer: true, allowKey: key, threadId: bot.threadId, requestId: card.card.requestHandle })).status).toBe(200);
  expect((await botState(bot.id)).alwaysAllow).toContain(key);
  return { bot, key };
}

describe("c26: the bot's Always allow in the owner's own scheduled routine", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_799, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-c26-granted-");
    const target = join(home, "Documents", "old").replaceAll("'", "''");
    const command = process.platform === "win32" ? `Remove-Item -Recurse -Force -LiteralPath '${target}'` : DELETE_OUTSIDE;
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      newBots: { permissionLevel: "ask" },
      instances: {
        deleter: {
          driver: "grokAgent",
          environment: sessionBoundAcpPermissionEnvironment({ FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_COMMAND: command }),
          config: { cli: FAKE_CLI, fullAuto: false },
        },
      },
    }));
    child = spawn(process.execPath, fakeEngineServerArgs(join(SERVER_DIR, "index.ts")), {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_DATA_DIR: join(home, ".murage"),
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    await stopFixtureServer(child);
    await removeTempDir(home);
  });

  it("a scheduled run of the owner's routine runs the granted delete with no card", async () => {
    const { bot } = await grantedBot("Gia");
    const created = await desktopApi("POST", "/api/routines", {
      name: "Granted sweep", prompt: "Sweep", botId: bot.id, permissionMode: "auto", timeoutMinutes: 20,
      schedule: { type: "once", at: Date.now() - 1000 }, runNow: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const routineId = created.body.routine.id as string;
    const run = await poll(async () => (await runs()).find((r) => r.routineId === routineId && r.triggerSource === "schedule") ?? null, 80_000);
    expect(run, `no scheduled run. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    const threadId = await poll(async () => (await runs()).find((r) => r.id === run.id)?.threadId ?? null, 40_000);
    expect(threadId, `scheduled run never reached its thread. stderr: ${stderr.slice(-1500)}`).toBeTruthy();
    // a card is the outcome this cut removes: stop waiting the moment one is up, else when the run ends
    const settled = await poll(async () => {
      const now = (await runs()).find((r) => r.id === run.id);
      return now && (["completed", "failed", "cancelled"].includes(now.status) || cards(await threadMessages(threadId!)).length) ? now : null;
    }, 40_000);
    const messages = await threadMessages(threadId!);
    expect(cards(messages).map((m) => m.card.reason ?? m.card.source ?? m.text), "the owner's granted delete carded in the owner's scheduled routine").toEqual([]);
    expect(settled).toMatchObject({ status: "completed" });
    expect(messages.some((m) => m.kind === "activity" && String(m.tool?.name ?? "").includes("(always allowed)")),
      JSON.stringify(messages.filter((m) => m.kind === "activity").map((m) => m.tool?.name))).toBe(true);
  }, 180_000);

  it("a webhook run of the same granted bot keeps the card", async () => {
    const { bot, key } = await grantedBot("Hal");
    const hook = await desktopApi("POST", "/api/webhooks", { name: "Fixture hook", prompt: "Sweep", botId: bot.id });
    expect(hook.status, JSON.stringify(hook.body)).toBeLessThan(300);
    expect((await desktopApi("POST", `/api/webhooks/${hook.body.webhook.id}/test`, {})).status).toBeLessThan(300);
    const held = await poll(async () => {
      for (const task of (await botState(bot.id)).tasks ?? []) {
        const card = await liveCard(task.threadId);
        if (card) return card;
      }
      return null;
    }, 40_000);
    expect(held, `the webhook run's granted delete did not card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    expect(held.card.allowKey ?? key).toBe(key);
  }, 120_000);
});
