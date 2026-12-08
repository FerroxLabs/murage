// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 q1024-memengines (GAPCHECK row 7, MAIN-RULING R2): a bot saving to its own memory is never carded, whichever engine
// answers, and its recall (memory_search) runs unasked. One row per ACP engine, driven through the engine's real driver and the
// fake ACP peer, the verdict taken from the production approver at Ask.
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { resolveCall, type GrantCall } from "../../../shared/app-action-grant.ts";
import { autoVerdict, type AutoApprover } from "../../auto-approve.ts";
import { GrokAgentDriver } from "./grok.ts";

vi.mock("node:child_process", async (original) => (await import("../../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));
process.env.MURAGE_ACP_MCP_READY_MS ??= "300";
process.env.MURAGE_ACP_MCP_OWN_READY_MS ??= "200";
process.env.MURAGE_ACP_MCP_LISTED_MS ??= "200";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const IDLE_MCP = fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const proxy = (name: string) => ({ command: process.execPath, args: [IDLE_MCP, name], env: {} });
const OWN = { agents: proxy("agents-proxy"), memory: proxy("memory-proxy") };
const ASK: AutoApprover = { autoApprove: false };

/** the shapes the engines stamp their own-server MCP asks with (Grok Build's dispatcher stamp). Engines that stamp nothing (Gemini, Kimi, Qwen, Hermes, Antigravity) are unproven by Rule 9 and their real ask shape is UNVERIFIED here: see OPEN-ENGINES.md */
const STAMPED = { "x.ai/tool": { version: 1, namespace: "grok_build", name: "use_tool", kind: "use_tool", label: "Use Tool", read_only: false } };
const stampedCall = (tool: string, input: object) => ({ toolCallId: `c-${tool}`, kind: "other", title: "Use Tool", rawInput: { variant: "UseTool", tool_name: `murage-memory__${tool}`, tool_input: input }, _meta: STAMPED });

const ENGINES: [string, any, (tool: string, input: object) => object][] = [
  ["grok", GrokAgentDriver, stampedCall],
];

useOutsideStoreFixture();
beforeEach(() => { vi.stubEnv("FAKE_ACP_MCP_READY", "1"); vi.stubEnv("FAKE_ACP_MCP_LIST", "all:ready"); });

describe("own memory save and recall, one row per ACP engine, at Ask", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  let scratch: string;
  beforeEach(() => { ensureDirs(); chmodSync(FAKE_CLI, 0o755); scratch = mkdtempSync(join(tmpdir(), "murage-engmem-")); });
  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE; delete process.env.FAKE_ACP_PERMISSION_TOOLCALL;
    recorder?.stop(); await instance?.dispose(); instance = undefined; await removeTempDir(scratch);
  });

  const asked = async (driver: any, id: string, toolCall: object) => {
    process.env.FAKE_ACP_MODE = "permission";
    process.env.FAKE_ACP_PERMISSION_TOOLCALL = JSON.stringify(toolCall);
    instance = await driver.create({ instanceId: "acp-test", displayName: "ACP Test", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance!.adapter);
    await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: id, text: "go", integrations: OWN } as any);
    const opened = (await recorder.until((e) => e.type === "request.opened")) as any;
    await instance!.adapter.respondToRequest(id, opened.requestId, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");
    return opened;
  };
  const callOf = (opened: any): GrantCall => ({ toolCall: opened.toolCall, toolIdentity: opened.toolIdentity, toolKind: opened.toolKind, mcpMounts: opened.mcpMounts, engine: opened.toolEngine, inputMissing: opened.toolInputMissing });

  describe.each(ENGINES)("%s", (_name, driver, shape) => {
    it.each([
      ["memory_save", { text: "the launch is Friday" }],
      ["memory_propose_correction", { id: "m-1", version: 1, replacement: "the launch is Monday" }],
      ["memory_search", { query: "the launch" }],
    ])("%s runs with no card at Ask", async (tool, input) => {
      const opened = await asked(driver, `t-${_name}-${tool}`, shape(tool, input));
      expect(resolveCall(callOf(opened))).toMatchObject({ kind: "mcp", mountId: "own:memory", tool, provenance: "own" });
      const verdict = autoVerdict(ASK, opened.tool, opened.summary, { call: callOf(opened) });
      expect(verdict).toMatchObject({ source: "own-unasked" });
      expect(verdict.approve).toEqual(expect.any(String));
    }, 40_000);
  });
});
