// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (ASTRA-MEMCLAIMS row 4, Astra/Fable/Opus High): after Fuigo compacts its context on its own (auto_compact_completed on
// _fuigo/session_notification), the next prompt on that thread carries the recovery line; a failed or cancelled compaction adds none; a
// turn that carried the line and then failed leaves it for the next prompt, and only a turn that ends ok spends it. Real FuigoAgentDriver,
// scripted fake Fuigo (fake-acp-cli fuigo-script); every value here is fake. A carrying turn the owner stopped leaves the line too, also when
// Fuigo answers the cancel with end_turn (Opus :9547 H2, Fable :9549 H2). Each row runs on its own thread, so no row sees another's mark.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance, RuntimeEvent } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import type { AcpConfig } from "./core.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

vi.mock("../../env-path.ts", async (original) => {
  const real = await original<typeof import("../../env-path.ts")>();
  return {
    ...real,
    captureOwnerEnv: vi.fn(async () => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") env[name] = value;
      return { env: { ...env, PATH: real.augmentedPath() }, capture: "session" as const };
    }),
  };
});

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const homes: string[] = [];
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;

beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
});
afterEach(async () => {
  recorder?.stop();
  recorder = undefined;
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) removeTempDirSync(home);
});

type Step = Record<string, unknown>;
const chunk = (at: number, text = "Hello. "): Step => ({ at, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const notify = (at: number, sessionUpdate: string): Step => ({ at, rail: "_fuigo/session_notification", update: { sessionUpdate } });
const endTurn = (at: number): Step => ({ at, result: { stopReason: "end_turn" } });
const failTurn = (at: number): Step => ({ at, error: { code: -32603, message: "fixture provider failure" } });
const RECOVERY = /\[This engine compacted its context since your last reply, so earlier details may be summarized or missing\. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]\n\n/;

async function fuigo(threadId: string) {
  const home = mkdtempSync(join(tmpdir(), "murage-memtruth-fuigo-"));
  homes.push(home);
  const scriptFile = join(home, "script.json"), promptDump = join(home, "prompt.json");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const start = async () => {
    instance = await driver.create({ instanceId: "memtruth-fuigo", displayName: "Fuigo", enabled: true,
      config: driver.decodeConfig({ cli, fullAuto: true }),
      environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT_FILE: scriptFile, FAKE_ACP_PROMPT_DUMP: promptDump,
        FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only" } });
    recorder = recordEvents(instance.adapter);
  };
  await start();
  /** Murage restarts: the driver instance goes and a new one starts on the same data folder. */
  const restart = async () => { recorder!.stop(); await instance!.dispose(); await start(); };
  const sent: string[] = [];
  const turn = async (text: string, script: Step[], ok: boolean) => {
    writeFileSync(scriptFile, JSON.stringify(script));
    writeFileSync(promptDump, "null");
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text, cwd: home });
    const done = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId, 15_000) as RuntimeEvent & { ok: boolean };
    expect(done).toMatchObject({ ok });
    sent.push(promptText());
  };
  const promptText = () => {
    const prompt = JSON.parse(readFileSync(promptDump, "utf8")) as Array<{ type: string; text?: string }> | null;
    return String(prompt?.find((part) => part.type === "text")?.text ?? "");
  };
  /** The owner presses Stop once Fuigo has taken the prompt; Fuigo then ends the prompt with `answer` (its reply to session/cancel). */
  const stopped = async (text: string, answer: "cancelled" | "end_turn") => {
    const gate = join(home, `answer-${sent.length}`);
    writeFileSync(scriptFile, JSON.stringify([chunk(20), { at: 0, gate, result: { stopReason: answer } }]));
    writeFileSync(promptDump, "null");
    const { turnId } = await instance!.adapter.sendTurn({ threadId, text, cwd: home });
    await vi.waitFor(() => expect(promptText()).toMatch(new RegExp(`${text}$`)), { timeout: 15_000, interval: 20 });
    await recorder!.until((e) => e.turnId === turnId && JSON.stringify(e).includes("Hello. "), 15_000);
    const stop = instance!.adapter.interruptTurn(threadId);
    writeFileSync(gate, "answer");
    await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId, 15_000);
    await stop;
    sent.push(promptText());
  };
  return { turn, stopped, restart, carried: () => sent.map((text) => RECOVERY.test(text)), sent };
}

describe("q1024-memtruth row 4: Fuigo auto-compaction", () => {
  it("W4-FUIGO-COMPACT the prompt after a completed auto-compaction carries the recovery line once; a failed or cancelled one adds none", async () => {
    const f = await fuigo("t-fuigo-compact");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.turn("second question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_failed"), endTurn(80)], true);
    await f.turn("third question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_cancelled"), endTurn(80)], true);
    await f.turn("fourth question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, false, false]);
    expect(f.sent[1]).toMatch(/second question$/);
  }, 60_000);

  it("W4-FUIGO-COMPACT-FAIL a turn that failed after its prompt was taken leaves the recovery line for the next prompt", async () => {
    const f = await fuigo("t-fuigo-compact-fail");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.turn("failed question", [chunk(20), failTurn(40)], false);
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-FUIGO-COMPACT-RESTART a restart between the compaction and the next prompt keeps the recovery line", async () => {
    const f = await fuigo("t-fuigo-compact-restart");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.restart();
    // what a new process reads: the mark is on disk once the old instance is gone
    const marksFile = join(DATA_DIR, "engine-compaction-marks.json");
    const onDisk = existsSync(marksFile) ? Object.keys(JSON.parse(readFileSync(marksFile, "utf8")) as object) : [];
    await f.turn("after restart", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true]);
    expect(onDisk).toContain("t-fuigo-compact-restart");
  }, 60_000);

  it("W4-FUIGO-COMPACT-STOP a carrying turn the owner stopped leaves the recovery line for the next prompt", async () => {
    const f = await fuigo("t-fuigo-compact-stop");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.stopped("stopped question", "cancelled");
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);

  it("W4-FUIGO-COMPACT-STOP-ENDTURN a stopped carrying turn that Fuigo still ends with end_turn leaves the recovery line", async () => {
    const f = await fuigo("t-fuigo-compact-stop-end");
    await f.turn("first question", [chunk(20), notify(40, "auto_compact_started"), notify(60, "auto_compact_completed"), endTurn(80)], true);
    await f.stopped("stopped question", "end_turn");
    await f.turn("second question", [chunk(20), endTurn(40)], true);
    await f.turn("third question", [chunk(20), endTurn(40)], true);
    expect(f.carried()).toEqual([false, true, true, false]);
  }, 60_000);
});
