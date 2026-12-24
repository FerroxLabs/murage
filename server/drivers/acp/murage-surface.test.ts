// control: retain the isolated turn and mount admission used by server dispatch.
import { CliMountRelay } from "../cli-mount-relay.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { murageToolList } from "../../testing/murage-tool-list.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GrokAgentDriver } from "./grok.ts";
import { FuigoAgentDriver } from "./fuigo.ts";
import { KimiAgentDriver } from "./kimi.ts";
import { QwenAgentDriver } from "./qwen.ts";
import { HermesAgentDriver } from "./hermes.ts";
import { GeminiAgentDriver } from "./gemini.ts";
import { DroidAgentDriver } from "./droid.ts";
import { CursorAgentDriver } from "./cursor.ts";
import { CustomAcpDriver, customAcpSupport } from "./custom.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";
import { recordEvents } from "../../testing/events.ts";
import { roomToolsLine, goalWakePrompt, projectCardPrompt } from "../../project-prompt.ts";
import { chiefOfStaffSystemPrompt } from "../../chief-of-staff.ts";
import { TURN_PROMPTS } from "../../bot-shapes.ts";
import { murageTool } from "../../murage-tool-surface.ts";
import { replayMetadata } from "../../turn-context.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";

// Run at the production readiness cap. The fake engine announces readiness
// only after every real fixture peer has answered its catalog request, and on
// a loaded host five peers can take longer than a short test cap to start
// (wave244-246: opencodeGo/gemini/qwen refused at 200 ms). Every peer here
// starts PEER_START_MS late so a cap shorter than a slow host's start goes red.
const PEER_START_MS = "300";

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => vi.unstubAllEnvs());

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const catalog = { default: "fixture-model", options: [{ id: "fixture-model", label: "Fixture" }] };
const openCode = createOpenCodeDriver(async () => catalog);
const drivers = [GrokAgentDriver, FuigoAgentDriver, KimiAgentDriver, QwenAgentDriver, HermesAgentDriver, GeminiAgentDriver, DroidAgentDriver, CursorAgentDriver, CustomAcpDriver, openCode];

it.each(drivers)("$driverKind resolves references against the real session mounts", async driver => {
  // Kimi preflights the entire catalog in an additional stdio guard. Keep
  // this fixture bounded while allowing that child chain to finish listing.
  if (driver === KimiAgentDriver) vi.stubEnv("MURAGE_ACP_MCP_LISTED_MS", "5000");
  const dir = mkdtempSync(join(tmpdir(), "pf-mcp-surface-"));
  const dump = join(dir, "spawn.json"), prompt = join(dir, "prompt.json");
  const instance = await driver.create({ instanceId: "pf-surface", displayName: "PF fixture", enabled: true,
    config: driver.decodeConfig({ cli, fullAuto: true }), environment: {
      HOME: dir, USERPROFILE: dir, FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_CONNECT_DELAY_MS: PEER_START_MS, FAKE_ACP_DUMP: dump, FAKE_ACP_PROMPT_DUMP: prompt,
      FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_MCP_READY_METHOD: driver === GrokAgentDriver ? "_x.ai/mcp_initialized" : "_fuigo/mcp_initialized", FAKE_ACP_MODELS: "fixture-model", CURSOR_API_KEY: "fixture-only", XAI_API_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only", OPENCODE_API_KEY: "fixture-only", FACTORY_API_KEY: "fixture-only",
    } });
  bindFixtureAdapter(instance.adapter);
  const recorder = recordEvents(instance.adapter);
  const relays: CliMountRelay[] = [];
  const createRelay = CliMountRelay.create;
  const observeRelay = vi.spyOn(CliMountRelay, "create").mockImplementation(async (...args) => {
    const relay = await createRelay(...args); relays.push(relay); return relay;
  });
  try {
    for (const [index, text] of [roomToolsLine(["Worker"]) + goalWakePrompt(true, { action: "start", title: "Ship", hasCriteria: false }), roomToolsLine(["Worker"]), TURN_PROMPTS.sectionPeers, chiefOfStaffSystemPrompt("chief", [{id:"chief",name:"Chief",chiefOfStaff:true,section:"Work"},{id:"worker",name:"Worker",section:"Work"}], true), projectCardPrompt(true,{ask:"Work on card 1: Draft",brief:"Ship"}) + roomToolsLine(["Worker"])].entries()) {
      const threadId = `pf-${index}`;
      rmSync(prompt, { force: true }); // each turn must write its own prompt
      await instance.adapter.sendTurn({ threadId, threadRecall: true, text: text + murageTool("memory_search") + `\nOpen it with ${murageTool("agent_browser_open", "browser")}.`, cwd: dir,
        integrations: { agents: { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-agents"], env: {} }, memory: { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory"], env: {} }, browser:{command:process.execPath,args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-browser"],env:{}},localComputer:{command:process.execPath,args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-computer"],env:{}},custom:{notes:{command:process.execPath,args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-notes"],env:{}}} } });
      await recorder.until(event => event.threadId === threadId && event.type === "turn.completed", 15000);
      const sessionMounts = JSON.parse(readFileSync(dump + ".mcp.json", "utf8")) as Array<{ name: string; args: string[] }>;
      // Native sessions receive shims. Observe the actual server-owned child
      // behind each matching name to inspect the original command's markers.
      const relay = relays.at(-1)!;
      const mounted = sessionMounts.map(server => {
        // Kimi's budget guard wraps the same server-owned shim. Verify both
        // layers, then inspect the relay child as for every other engine.
        const shimArgs = driver === KimiAgentDriver ? (() => {
          expect(server.args[0]).toBe("-e");
          expect(server.args[2]).toBe("--");
          expect(server.args[3]).toBe(process.execPath);
          return server.args.slice(4);
        })() : server.args;
        expect(shimArgs[0]).toMatch(/cli-mount-shim/);
        const child = relay.mounts.get(server.name)?.child;
        expect(child).toBeDefined();
        return { ...server, args: child!.spawnargs.slice(1) };
      });
      const mounts = { agents: mounted.find(server => server.args.includes("fixture-agents"))?.name, memory: mounted.find(server => server.args.includes("fixture-memory"))?.name };
      expect(mounts.agents).toBeTruthy(); expect(mounts.memory).toBeTruthy();
      // A turn refused on the MCP-listed cap never reaches the engine prompt.
      expect(existsSync(prompt), "turn reached the engine (not refused on the MCP-listed cap)").toBe(true);
      const shown = JSON.stringify(JSON.parse(readFileSync(prompt, "utf8")));
      for (const tool of [...text.matchAll(/\{\{murage-tool:[^:}]+:([a-z_]+)\}\}/g)].map(match => match[1]).concat("memory_search")) {
        expect(await murageToolList(tool.startsWith("memory_") ? "memory" : "agents", index === 0 ? "lead" : index === 1 || index === 4 ? "member" : "")).toContain(tool);
        const server = tool.startsWith("memory_") ? mounts.memory : mounts.agents;
        const expected = driver === FuigoAgentDriver || driver === GrokAgentDriver
          ? `use_tool with tool_name "${server}__${tool}"` : `the tool "${tool}" on MCP server "${server}"`;
        expect(shown).toContain(JSON.stringify(expected).slice(1, -1));
      }
      expect(shown).not.toContain("{{murage-tool:");
      // The browser is its own server: its tools render under its mount.
      const browser = mounted.find(server => server.args.includes("fixture-browser"))?.name;
      expect(browser).toBeTruthy();
      expect(shown).toContain(JSON.stringify(driver === FuigoAgentDriver || driver === GrokAgentDriver
        ? `use_tool with tool_name "${browser}__agent_browser_open"` : `the tool "agent_browser_open" on MCP server "${browser}"`).slice(1, -1));
      // q1024-toolaudit W-RECALL-ACP: Fuigo and Grok reach MCP tools only through use_tool, so the thread recall line names the
      // thread tool there under this session's real memory mount; the neutral ACP engines keep the plain tool name.
      expect(shown).toContain(JSON.stringify(driver === FuigoAgentDriver || driver === GrokAgentDriver
        ? `call use_tool with tool_name "${mounts.memory}__thread_search"; use_tool with tool_name "${mounts.memory}__thread_read" opens` : "call thread_search; thread_read opens").slice(1, -1));
      if (driver === FuigoAgentDriver || driver === GrokAgentDriver) {
        expect(shown).toContain("Murage tools are MCP tools. Call use_tool");
        for (const server of mounted) expect(shown).toContain(server.name);
        expect(shown).not.toMatch(/use (ask_bot|delegate_bot)\b/);
      }
    }
  } finally { observeRelay.mockRestore(); recorder.stop(); await instance.dispose(); removeTempDirSync(dir); }
}, 60000);

// q1024-toolaudit W-REPLAY-ACP (ASTRA r3 / FABLE :11956 High 1): when the stored session cannot be restored (the engine answers
// session/load with null), Grok (replayGrokTurn) and Fuigo (replayTurn) rebuild the prompt from the transcript and turn.replayMetadata
// after the turn was rendered. The omitted-lines notice in that metadata names memory_search and thread_search through use_tool under
// this session's real memory mount.
it.each([GrokAgentDriver, FuigoAgentDriver])("W-REPLAY-ACP $driverKind names the memory tools of a replay rebuilt after a failed restore", async driver => {
  const dir = mkdtempSync(join(tmpdir(), "pf-mcp-replay-"));
  const dump = join(dir, "spawn.json"), prompt = join(dir, "prompt.json");
  const instance = await driver.create({ instanceId: "pf-replay", displayName: "PF fixture", enabled: true,
    config: driver.decodeConfig({ cli, fullAuto: true }), environment: {
      HOME: dir, USERPROFILE: dir, FAKE_ACP_MODE: "happy", FAKE_ACP_LOAD_NULL: "1", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_DUMP: dump, FAKE_ACP_PROMPT_DUMP: prompt,
      FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_MCP_READY_METHOD: driver === GrokAgentDriver ? "_x.ai/mcp_initialized" : "_fuigo/mcp_initialized", FAKE_ACP_MODELS: "fixture-model", XAI_API_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only",
    } });
  bindFixtureAdapter(instance.adapter);
  const recorder = recordEvents(instance.adapter);
  const relays: CliMountRelay[] = [];
  const createRelay = CliMountRelay.create;
  const observeRelay = vi.spyOn(CliMountRelay, "create").mockImplementation(async (...args) => {
    const relay = await createRelay(...args); relays.push(relay); return relay;
  });
  try {
    const threadId = "pf-replay";
    await instance.adapter.sendTurn({ threadId, text: "latest question", cwd: dir, resumeCursor: "fixture-gone-session", replayMetadata: replayMetadata(5),
      transcript: [{ id: "row-1", role: "user", text: "earlier question" }, { id: "row-2", role: "assistant", text: "earlier answer" }],
      integrations: { memory: { command: process.execPath, args: [fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url)), "fixture-memory"], env: {} } } });
    await recorder.until(event => event.threadId === threadId && event.type === "turn.completed", 15000);
    const sessionMounts = JSON.parse(readFileSync(dump + ".mcp.json", "utf8")) as Array<{ name: string }>;
    const memory = sessionMounts.find(server => relays.at(-1)!.mounts.get(server.name)?.child?.spawnargs.includes("fixture-memory"))?.name;
    expect(memory).toBeTruthy();
    const shown = String((JSON.parse(readFileSync(prompt, "utf8")) as Array<{ type: string; text?: string }>).find(part => part.type === "text")?.text ?? "");
    expect(shown, "the prompt is the rebuilt replay").toMatch(/could not be restored|provider session binding changed/);
    expect(shown).toContain("earlier answer");
    expect(shown, "replayed notice names the memory tools through use_tool").toContain(`look it up with use_tool with tool_name "${memory}__memory_search" or use_tool with tool_name "${memory}__thread_search" when those tools are available`);
  } finally { observeRelay.mockRestore(); recorder.stop(); await instance.dispose(); removeTempDirSync(dir); }
}, 60000);

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

// The scripted ACP has no external model host.
let restoreFixtureHost: (() => void) | undefined;
beforeEach(() => { const spy = vi.spyOn(customAcpSupport, "fluxReach").mockReturnValue("elsewhere"); restoreFixtureHost = () => spy.mockRestore(); });
afterEach(() => restoreFixtureHost?.());
