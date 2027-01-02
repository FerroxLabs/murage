// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

interface EngineDump {
  pid: number;
  prompt: unknown;
  mcpConfig?: { mcpServers: Record<string, { env?: Record<string, string> }> };
}

it.each(["same process", "restart", "older saved options"])("a held direct card resumes once with memory active (%s)", async scenario => {
  const fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
    const { ACTING_TOOL_KEYS } = await import(${JSON.stringify(new URL("./engine-profile.ts", import.meta.url).href)});
    const data = process.env.MURAGE_DATA_DIR;
    const file = join(data, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    for (const id of ['text', 'continue']) config.instances[id] = { ...config.instances.verification, displayName: id };
    writeFileSync(file, JSON.stringify(config));
    const create = ClaudeDriver.create.bind(ClaudeDriver);
    ClaudeDriver.create = async input => {
      const instance = await create(input);
      if (input.instanceId === 'text') {
        const adapter = instance.adapter;
        adapter.capabilities = { ...adapter.capabilities, ...Object.fromEntries(ACTING_TOOL_KEYS.map(key => [key, false])) };
      }
      return instance;
    };
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
  ` });
  try {
    let desktop: Record<string, string> = {};
    const api = async (method: string, path: string, body?: unknown, auth = desktop): Promise<any> => {
      const res = await fetch(fixture.info.url + path, {
        method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${method} ${path} returned ${res.status}`);
      return res.json();
    };
    const signIn = async () => {
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).secret };
    };
    const readLines = <T>(file: string): T[] => existsSync(file)
      ? readFileSync(file, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as T)
      : [];
    const engine = () => readLines<EngineDump>(fixture.fixtureDumpLogPath);
    await signIn();
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const { instances } = await api("GET", "/api/instances");
    const model = instances.find((item: { instanceId: string }) => item.instanceId === "verification").models.options[0].id;
    const { bot } = await api("POST", "/api/bots", { name: "Report", modelSelection: { instanceId: "verification", model } });
    const botPath = `/api/bots/${bot.id}`;
    const threadId = bot.threadId;
    const setEngine = (instanceId: string) => api("PATCH", `${botPath}/tasks/${threadId}`, { modelSelection: { instanceId, model } });
    const idle = async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: { id: string }) => row.id === bot.id)?.busy === false;
    const admittedWithMemory = () => readFileSync(fixture.info.logPath, "utf8").split("\n")
      .filter(line => line.endsWith(`thread=${threadId}`) && /turn dispatch recall=(full|empty|partial|words)\b/.test(line)).length;
    const held = async () => {
      const { messages } = await api("GET", `/api/threads/${threadId}/messages?limit=100`);
      return messages.findLast((row: { murage?: { kind?: string } }) => row.murage?.kind === "queue")?.murage.held;
    };
    const words = "Please sort the report by region.";
    await api("PATCH", botPath, { computer: "off", browser: false, composio: false });
    await api("POST", botPath + "/messages", { threadId, text: `__fixture_hold_authority__ ${words}` });
    await expect.poll(() => engine().length, { timeout: 20_000 }).toBe(1);
    await expect.poll(admittedWithMemory, { timeout: 20_000 }).toBe(1);
    const turn = withTurnSecrets(engine()[0]);
    const env = Object.values(turn.mcpConfig?.mcpServers ?? {}).find(server => server.env?.MURAGE_COMMS_TOKEN)?.env;
    if (!env?.MURAGE_COMMS_TOKEN) throw new Error("Missing turn credential");
    const { messageId } = await api("POST", "/api/internal/request-credential",
      { fromBotId: bot.id, fromThreadId: threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
    await expect.poll(idle, { timeout: 20_000 }).toBe(true);
    await setEngine("text");
    const answer = () => api("POST", `${botPath}/secret-cards/${messageId}/dismiss`, { threadId });
    expect(await answer()).toMatchObject({ dismissed: true, resumed: true });
    await expect.poll(async () => (await held())?.count, { timeout: 20_000 }).toBe(1);
    expect(engine()).toHaveLength(1);

    const older = scenario === "older saved options";
    if (older) await fixture.stop();
    const file = join(fixture.info.dataDir, "bots.json");
    const roster = JSON.parse(readFileSync(file, "utf8"));
    const item = roster.find((row: { id: string }) => row.id === bot.id)?.tasks
      .find((task: { threadId: string }) => task.threadId === threadId)?.heldContinuations
      .find((row: { cardId: string }) => row.cardId === messageId);
    expect(item?.options).toBeDefined();
    if (older) {
      item.options.recallReadiness = {};
      writeFileSync(file, JSON.stringify(roster));
    }
    if (scenario !== "same process") {
      await fixture.restart();
      await signIn();
      expect((await held())?.count).toBe(1);
    }
    await setEngine("continue");
    await expect.poll(() => {
      const prompts = engine().slice(1).map(dump => JSON.stringify(dump.prompt));
      const failed = readFileSync(fixture.info.logPath, "utf8").split("\n").find(line => line.includes(`dispatch preparation failed on thread ${threadId}:`));
      return prompts.length ? prompts : failed;
    }, { timeout: 20_000 }).toEqual([expect.stringContaining(words)]);
    if (!older) expect(item.options).not.toHaveProperty("recallReadiness");
    expect(JSON.stringify(engine()[1].prompt)).toContain("Murage credential update: the user declined");
    await expect.poll(admittedWithMemory, { timeout: 20_000 }).toBe(scenario === "same process" ? 2 : 1);
    await expect.poll(idle, { timeout: 20_000 }).toBe(true);
    expect((await held())?.count).toBe(0);
    await answer();
    await fixture.restart();
    await signIn();
    await answer();
    expect((await held())?.count).toBe(0);
    // A repeated answer that started another turn would reach the engine shortly after the queue is empty.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect((await held())?.count).toBe(0);
    expect(engine()).toHaveLength(2);
  } finally { await fixture.close(); }
}, 120_000);
