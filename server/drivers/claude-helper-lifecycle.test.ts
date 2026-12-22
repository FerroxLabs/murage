import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import * as procs from "../procs.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver } from "./claude.ts";

vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const FAKE_CLI = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));

describe("Claude background helper lifecycle", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    vi.unstubAllEnvs();
  });

  async function heldHelperProtocol(threadId: string, count = 2, backgroundTaskCapMs = 30_000) {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    vi.stubEnv("FAKE_CLAUDE_BG_HOLD", "1");
    vi.stubEnv("FAKE_CLAUDE_BG_ASKS", "0");
    vi.stubEnv("FAKE_CLAUDE_BG_TASKS", String(count));
    const spawns = vi.spyOn(procs, "spawnCli");
    try {
      const fixture = instance = await ClaudeDriver.create({
        instanceId: "claude-helpers",
        displayName: "Claude Helper Fixture",
        environment: {},
        enabled: true,
        config: { cli: FAKE_CLI, permissionMode: "acceptEdits", backgroundTaskCapMs },
      });
      const { adapter } = fixture;
      bindFixtureAdapter(adapter);
      recorder = recordEvents(adapter);
      const { turnId } = await adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "__fixture_background__" });
      // The native tee and result handler run synchronously in the same read.
      const path = join(NATIVE_DIR, `${threadId}.ndjson`);
      await expect.poll(() => existsSync(path) && readFileSync(path, "utf8").split("\n").filter(Boolean).some(line => {
        const { dir, msg } = JSON.parse(line);
        return dir === "in" && msg?.type === "result" && msg.usage?.input_tokens === 1 && msg.usage?.output_tokens === 1;
      })).toBe(true);
      const child = spawns.mock.results.find(result => result.type === "return"
        && result.value.spawnargs.some(arg => arg.includes("--input-format")))?.value;
      const stdout = child?.stdout;
      if (!stdout) throw new Error("Claude fixture did not open its protocol pipe");
      const frame = (value: object) => stdout.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
      return { adapter, child, frame, turnId };
    } finally { spawns.mockRestore(); }
  }

  const helperSnapshot = () => recorder.events.filter(e => e.type === "turn.subtask").at(-1)?.subtasks;

  it("reports all three helpers stopped on the confirmed owner interrupt", async () => {
    const threadId = "t-bg-three-stop";
    const { adapter, turnId } = await heldHelperProtocol(threadId, 3);
    expect(helperSnapshot()).toHaveLength(3);
    await adapter.interruptTurn(threadId);
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId))
      .toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(helperSnapshot()).toMatchObject(Array(3).fill({ status: "stopped", endedAt: expect.any(Number) }));
    expect(recorder.events.filter(e => e.type === "turn.completed")).toHaveLength(1);
  });

  it.each([true, false])("a Claude result saying cancelled (is_error=%s) leaves live helpers working", async (is_error) => {
    const threadId = `t-bg-cancel-result-${is_error}`;
    const { adapter, child, frame, turnId } = await heldHelperProtocol(threadId);
    frame({ type: "result", is_error, stop_reason: "cancelled" });
    expect(child.exitCode).toBeNull();
    frame({ type: "system", subtype: "task_progress", task_id: "bgtask2", usage: { tool_uses: 9 } });
    expect(helperSnapshot()).toMatchObject([{ id: "bgtask1", status: "started" }, { id: "bgtask2", status: "running", toolCount: 9 }]);
    expect(recorder.events.some(e => e.type === "turn.completed")).toBe(false);
    await adapter.interruptTurn(threadId);
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId))
      .toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(helperSnapshot()).toMatchObject(Array(2).fill({ status: "stopped" }));
  });

  it("removes omitted unreported helpers on a Claude background snapshot", async () => {
    const { frame, turnId } = await heldHelperProtocol("t-bg-removed");
    frame({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bgtask2", task_type: "local_agent" }] });
    expect(helperSnapshot()).toMatchObject([{ id: "bgtask2", status: "started" }]);
    expect(recorder.events.filter(e => e.type === "turn.subtask").at(-1)?.subtask)
      .toMatchObject({ id: "bgtask1", status: "removed" });
    frame({ type: "system", subtype: "task_progress", task_id: "bgtask1", usage: { tool_uses: 9 } });
    frame({ type: "system", subtype: "task_progress", task_id: "bgtask2", usage: { tool_uses: 4 } });
    expect(helperSnapshot()).toMatchObject([{ id: "bgtask2", status: "running", toolCount: 4 }]);
    frame({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect(helperSnapshot()).toEqual([]);
    frame({ type: "result", is_error: false, stop_reason: "end_turn" });
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "end_turn" });
  });

  it("ignores a repeated start for a stopped Claude helper while a new helper runs", async () => {
    vi.stubEnv("MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS", "1000");
    const { frame, turnId } = await heldHelperProtocol("t-bg-repeated-start", 2, 1000);
    const start = (task_id: string) => frame({ type: "system", subtype: "task_started", task_id, task_type: "local_agent", is_backgrounded: true });
    const finish = (task_id: string, status: string) => frame({ type: "system", subtype: "task_notification", task_id, status });
    finish("bgtask1", "stopped");
    start("bgtask1");
    start("fresh");
    expect(helperSnapshot()).toMatchObject([{ id: "bgtask1", status: "stopped" }, { id: "bgtask2" }, { id: "fresh", status: "started" }]);
    finish("bgtask2", "completed");
    finish("fresh", "completed");
    frame({ type: "result", is_error: false, stop_reason: "end_turn" });
    expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "end_turn" });
  });

});
