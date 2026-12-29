// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 remotedm (B): when a turn's agents, memory or browser mount is missing, the lines that name those tools are left out
// of the instructions (renderMurageTools). The engine must still be told, in the instructions it receives, which tool groups
// it cannot use this turn, so it says so instead of pretending. Driven through each driver's own sendTurn with its fake CLI;
// the assertion reads what the fake engine process was handed.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { recordAdmittedEvents as recordEvents } from "../testing/admitted-events.ts";
import { murageTool } from "../murage-tool-surface.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const IDLE_MCP = fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url));
const mount = () => ({ command: process.execPath, args: [IDLE_MCP], env: {} });
const AGENTS_WORDS = "Murage's own tools (other bots, tasks, files and schedules)";
const MEMORY_WORDS = "memory (saved notes and past conversations)";
const BROWSER_WORDS = "the browser";
const HEADER = "Not available in this turn:";
const SYSTEM = [
  `To ask another bot, call ${murageTool("ask_bot")}.`,
  `Before saying you do not remember, call ${murageTool("memory_search")}.`,
  `To read a page, call ${murageTool("agent_browser_snapshot", "browser")}.`,
].join("\n");

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => vi.unstubAllEnvs());

const drivers = [
  { driver: ClaudeDriver, cli: "fake-claude-cli.ts", key: "FAKE_CLAUDE_DUMP" },
  { driver: CodexDriver, cli: "fake-codex-app-server.ts", key: "FAKE_CODEX_DUMP" },
];
const rows = [
  { name: "no mounts", integrations: {}, missing: [AGENTS_WORDS, MEMORY_WORDS, BROWSER_WORDS], present: [] as string[] },
  { name: "agents only", integrations: { agents: mount() }, missing: [MEMORY_WORDS, BROWSER_WORDS], present: [AGENTS_WORDS] },
  { name: "memory only", integrations: { memory: mount() }, missing: [AGENTS_WORDS, BROWSER_WORDS], present: [MEMORY_WORDS] },
  { name: "phoneJobs only", integrations: { phoneJobs: mount() }, missing: [AGENTS_WORDS, MEMORY_WORDS, BROWSER_WORDS], present: ["the owner's phone"] },
];

it.each(drivers.flatMap(entry => rows.map(row => ({ ...entry, ...row }))))("$driver.driverKind, $name: the engine is told which tool groups it cannot use", async ({ driver, cli, key, integrations, missing, present }) => {
  const dir = mkdtempSync(join(tmpdir(), "missing-tools-"));
  const dump = join(dir, "dump.json");
  const config = driver.decodeConfig({ cli: fileURLToPath(new URL(`../testing/${cli}`, import.meta.url)), fullAuto: true, permissionMode: "acceptEdits" });
  const instance = await driver.create({ instanceId: "mt-fixture", displayName: "MT", enabled: true, config: config as never,
    environment: { HOME: dir, USERPROFILE: dir, [key]: dump } });
  const recorder = recordEvents(instance.adapter);
  const threadId = `mt-${driver.driverKind}-${Object.keys(integrations).join("-") || "none"}`;
  try {
    const system = "phoneJobs" in integrations ? `${SYSTEM}\nCall ${murageTool("status", "phone")}.` : SYSTEM;
    await instance.adapter.sendTurn(fixtureMountTurn({ threadId, text: "Ask Reed for the draft.", system, cwd: dir, integrations } as never));
    expect(await recorder.until(event => event.threadId === threadId && event.type === "turn.completed", 15000)).toMatchObject({ ok: true });
    const handed = readFileSync(dump, "utf8");
    // The engine got the notice, naming exactly the groups whose mount is missing.
    const notice = JSON.stringify(`${HEADER} ${missing.join("; ")}.`).slice(1, -1);
    expect(handed).toContain(notice);
    for (const words of present) expect(handed).not.toContain(JSON.stringify(words).slice(1, -1) + ";");
  } finally {
    recorder.stop(); await instance.dispose();
    removeTempDirSync(dir);
  }
}, 30_000);

it.each(drivers)("$driver.driverKind: a turn with every group it names mounted carries no notice", async ({ driver, cli, key }) => {
  const dir = mkdtempSync(join(tmpdir(), "missing-tools-all-"));
  const dump = join(dir, "dump.json");
  const config = driver.decodeConfig({ cli: fileURLToPath(new URL(`../testing/${cli}`, import.meta.url)), fullAuto: true, permissionMode: "acceptEdits" });
  const instance = await driver.create({ instanceId: "mt-fixture", displayName: "MT", enabled: true, config: config as never,
    environment: { HOME: dir, USERPROFILE: dir, [key]: dump } });
  const recorder = recordEvents(instance.adapter);
  const threadId = `mt-all-${driver.driverKind}`;
  try {
    const system = SYSTEM.split("\n").slice(0, 2).join("\n");
    await instance.adapter.sendTurn(fixtureMountTurn({ threadId, text: "Ask Reed.", system, cwd: dir, integrations: { agents: mount(), memory: mount() } } as never));
    expect(await recorder.until(event => event.threadId === threadId && event.type === "turn.completed", 15000)).toMatchObject({ ok: true });
    const handed = readFileSync(dump, "utf8");
    expect(handed).toContain("ask_bot");
    expect(handed).not.toContain(HEADER);
  } finally {
    recorder.stop(); await instance.dispose();
    removeTempDirSync(dir);
  }
}, 30_000);
