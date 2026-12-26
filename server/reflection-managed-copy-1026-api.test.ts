// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const model = "fixture-reflection";
const engine = "Grok fixture";
const cli = join(import.meta.dirname, "testing", "fake-acp-cli.ts");

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    // Reflection waits while the whole computer is overloaded, as it should; this row is about what it says once it runs.
    await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
    const fs = await import("node:fs");
    const path = await import("node:path");
    const home = path.join(process.env.MURAGE_DATA_DIR, "fixture-grok");
    process.env.GROK_HOME = home;
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "managed_config.toml"), "");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.language = "de";
    cfg.instances.grokFixture = {
      driver: "grokAgent", displayName: ${JSON.stringify(engine)},
      config: { cli: ${JSON.stringify(cli)}, fullAuto: false },
      environment: { FAKE_ACP_MODELS: ${JSON.stringify(model)}, FAKE_ACP_MCP_READY: "1",
        FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" },
    };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const realNow = Date.now.bind(Date);
    const skew = path.join(process.env.MURAGE_DATA_DIR, "fixture-advance-clock");
    Date.now = () => realNow() + (fs.existsSync(skew) ? 45 * 60_000 : 0);
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);

afterAll(async () => { await fixture?.close(); });

it.skipIf(process.platform === "win32")("reports managed reflection settings in the owner's language after a real engine preflight", async () => {
  const { writeFileSync } = await import("node:fs");
  const created = await api("POST", "/api/bots", { name: "Managed reflection", modelSelection: { instanceId: "grokFixture", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { continuity: true, continuityOptions: { reflect: true } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Remember the blue notebook." })).status).toBe(202);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
  writeFileSync(join(fixture.info.dataDir, "fixture-advance-clock"), "");
  const status = async () => (await api("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot.id })).body;
  await expect.poll(async () => (await status()).support?.reason, { timeout: 90_000, interval: 500 }).toMatch(/^managed-config:/);
  expect((await status()).support.copy).toBe("Reflexion ist auf diesem Computer aus, weil Grok fixture hier verwaltete Einstellungen hat. Dieser Bot behält seinen Verlauf und sein Briefing. Die Reflexion startet wieder, wenn diese Einstellungen entfernt werden.");
}, 125_000);
