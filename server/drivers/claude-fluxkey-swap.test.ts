// H76: a running bot picks up a changed Flux key without a restart. Real ClaudeDriver over the fake CLI, a Flux model, the
// key changed through the server's own save step (createFluxConnectionApply.apply, the one write path of /api/flux-connection).
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withClaudeFixtureCwd } from "../testing/claude-s2-wire-receipt.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { ensureDirs, loadConfig } from "../config.ts";
import { createFluxConnectionApply } from "../flux-connection-apply.ts";
import { ClaudeDriver } from "./claude.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
import { warmPool } from "./warm-pool.ts";
import type { ProviderInstance } from "../contracts.ts";

setWarmS2rSource(() => ({ warmS2r: true }));
vi.mock("./process-tree.ts", async (original) => {
  const actual = await original<typeof import("./process-tree.ts")>();
  return { ...actual, descendantBaseline: () => Promise.resolve(new Set<number>()), untrackedDescendants: () => Promise.resolve(new Set<number>()) };
});
vi.mock("./claude-s2-qualification.ts", async original => {
  const actual = await original<typeof import("./claude-s2-qualification.ts")>();
  const { withClaudeWireReceipt } = await import("../testing/claude-s2-wire-receipt.ts");
  return withClaudeWireReceipt(actual);
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const OLD = "sk-flux-FAKE_HOTSWAP_OLD", NEXT = "sk-flux-FAKE_HOTSWAP_NEXT";

describe("H76 Flux key hot swap on a running bot", () => {
  let instance: ProviderInstance, recorder: EventRecorder, scratch: string, dump: string;
  const apply = createFluxConnectionApply({
    config: () => loadConfig(), cloudHome: false,
    persistCloudCredentialPatch: async () => {}, dropFluxBrokerToken: () => {}, providerConnectionsChanged: async () => {}, retireEngines: () => { warmPool.drainKey(); },
  });
  const saveKey = (key: string) => apply.apply({ bank: "[]", workspaceKey: key, aliases: [] } as never, false, false);
  const sessions = new Map<string, string>();
  const run = async (threadId: string, text: string) => {
    const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text, model: "flux-auto", ...(sessions.has(threadId) ? { resumeCursor: sessions.get(threadId) } : {}) });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
    const started = [...recorder.events].reverse().find((e) => e.type === "session.started" && e.threadId === threadId) as { sessionId?: string } | undefined;
    if (started?.sessionId) sessions.set(threadId, started.sessionId);
    expect(existsSync(dump)).toBe(true);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    return { pid: seen.pid as number, key: seen.bedrockEnv?.ANTHROPIC_API_KEY as string | undefined };
  };
  beforeEach(async () => {
    ensureDirs(); chmodSync(FAKE_CLI, 0o755); sessions.clear();
    scratch = mkdtempSync(join(tmpdir(), "murage-fluxkey-swap-"));
    process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config-default");
    dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump; process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    instance = await ClaudeDriver.create({ instanceId: "claude-fluxkey-test", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    bindFixtureAdapter(instance.adapter); withClaudeFixtureCwd(instance.adapter);
    recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_DUMP; delete process.env.FAKE_CLAUDE_DUMP_EACH_TURN; delete process.env.CLAUDE_CONFIG_DIR;
    recorder?.stop(); await instance?.dispose(); await removeTempDir(scratch);
  });

  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("a key save retires the engine held warm with the old key, and the next turn spawns on the new one", async () => {
    await saveKey(OLD);
    const first = await run("t-swap", "one");
    expect(first.key).toBe(OLD);
    expect(alive(first.pid)).toBe(true); // held warm between turns, holding the old key in its environment
    await saveKey(NEXT);
    await vi.waitFor(() => expect(alive(first.pid)).toBe(false), { timeout: 10_000 });
    const second = await run("t-swap", "two");
    expect(second.key).toBe(NEXT);
    expect(second.pid).not.toBe(first.pid);
  });

  it("a turn in flight finishes on the old key; its engine retires when it settles, and the next turn uses the new key", async () => {
    const gate = join(scratch, "gate");
    process.env.FAKE_CLAUDE_HOLD_MARKER = "__hold_here__"; process.env.FAKE_CLAUDE_HOLD_GATE = gate; process.env.FAKE_CLAUDE_HOLD_SEEN = join(scratch, "seen");
    try {
      await saveKey(OLD);
      const sent = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-busy", text: "__hold_here__ one", model: "flux-auto" });
      await vi.waitFor(() => expect(existsSync(process.env.FAKE_CLAUDE_HOLD_SEEN!)).toBe(true), { timeout: 10_000 });
      const running = JSON.parse(readFileSync(dump, "utf8"));
      expect(running.bedrockEnv.ANTHROPIC_API_KEY).toBe(OLD);
      await saveKey(NEXT);
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(alive(running.pid)).toBe(true); // not cut: the turn in flight keeps its engine
      writeFileSync(gate, "go");
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId);
      expect(recorder.events.find((e) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(alive(running.pid)).toBe(false), { timeout: 10_000 }); // retired at settle
      const next = await run("t-busy", "two");
      expect(next.key).toBe(NEXT);
      expect(next.pid).not.toBe(running.pid);
    } finally { for (const name of ["FAKE_CLAUDE_HOLD_MARKER", "FAKE_CLAUDE_HOLD_GATE", "FAKE_CLAUDE_HOLD_SEEN"]) delete process.env[name]; }
  });

  it("a save with the same key retires nothing", async () => {
    await saveKey(OLD);
    const first = await run("t-same", "one");
    await saveKey(OLD);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(alive(first.pid)).toBe(true);
  });
});
