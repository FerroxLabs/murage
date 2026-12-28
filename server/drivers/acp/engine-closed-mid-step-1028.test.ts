// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An engine that closes while a step of its reply is still running, through the driver with the scripted fake engine. Nothing stops
// that step, so the owner reads that it may still be running, and the bot reads it once, in front of its next prompt.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const CLOSED = "Fuigo closed (exit code 9) before it finished its reply";
const OWNER = `${CLOSED}. A step it had started may still be running, or may have finished.`;
const BOT = "That step was not cancelled, whatever the record above says: it may still be running, or it may have finished.";
// The order a real Fuigo 1.0.53 reports a command in: announced with no status, then in_progress once it really starts (after any question).
const step = (at: number, status: string, toolCallId = "t1") => ({ at, update: status === "announced" ? { sessionUpdate: "tool_call", toolCallId, title: "run", kind: "execute" } : { sessionUpdate: "tool_call_update", toolCallId, status } });
const ask = { at: 60, request: { id: "ask-1", method: "session/request_permission", params: { toolCall: { toolCallId: "t1", title: "run", kind: "execute", status: "pending" }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } } };
const ANSWERED = [{ at: 10, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fine." } } }, { at: 20, result: { stopReason: "end_turn" } }];

let home: string, script: string, rpc: string, instance: ProviderInstance | undefined, recorder: EventRecorder | undefined;
beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH/i.test(key)) vi.stubEnv(key, "");
  home = mkdtempSync(join(tmpdir(), "murage-closed-step-"));
  script = join(home, "script.json"); rpc = join(home, "rpc.jsonl");
});
afterEach(async () => {
  recorder?.stop(); recorder = undefined;
  await instance?.dispose(); instance = undefined;
  vi.unstubAllEnvs();
  removeTempDirSync(home);
});
async function engine(): Promise<void> {
  instance = await FuigoAgentDriver.create({ instanceId: "fuigo-closed-step", displayName: "Fuigo", enabled: true, config: FuigoAgentDriver.decodeConfig({ cli, fullAuto: false }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT_FILE: script, FAKE_ACP_RPC_FULL_LOG: rpc, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only" } });
  recorder = recordEvents(instance.adapter);
}
/** One turn to its end: how it ended, and the error lines it showed. */
async function turn(text: string, steps: unknown[], threadId = "closed-step", botId = "bot-a"): Promise<{ done: unknown; errors: string[] }> {
  writeFileSync(script, JSON.stringify(steps));
  const from = recorder!.events.length;
  await instance!.adapter.sendTurn({ threadId, text, cwd: home, warmIdentity: { botId, audience: "owner", decidedOwner: true, humanPrincipal: "" } });
  await vi.waitFor(() => expect(recorder!.events.slice(from).some(event => event.type === "turn.completed")).toBe(true), { timeout: 15_000 });
  const mine = recorder!.events.slice(from);
  return { done: mine.find(event => event.type === "turn.completed"), errors: mine.filter(event => event.type === "runtime.error").map(event => (event as { message: string }).message) };
}
const prompts = () => readFileSync(rpc, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.method === "session/prompt").map(row => row.params.prompt[0].text as string);

it("closed while a step was running: the owner reads it, the bot reads it at its next prompt, once, and nothing is sent again by itself", async () => {
  await engine();
  const first = await turn("make the report", [step(20, "announced"), step(30, "in_progress"), { at: 200, exit: 9 }]);
  expect(first.done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
  expect(first.errors).toEqual([OWNER]);
  expect(prompts()).toHaveLength(1);
  // Another conversation is told nothing.
  await turn("hello there", ANSWERED, "another-chat");
  expect(prompts()[1]).not.toContain("Note from Murage");
  // Neither is another bot of the same room, and it does not use the note up.
  await turn("your view?", ANSWERED, "closed-step", "bot-b");
  expect(prompts()[2]).not.toContain("Note from Murage");
  expect((await turn("go on", ANSWERED)).done).toMatchObject({ ok: true });
  expect(prompts()[3]).toContain(BOT);
  expect(prompts()[3]).toContain("go on");
  await turn("and now", ANSWERED);
  expect(prompts()).toHaveLength(5);
  expect(prompts()[4]).not.toContain("Note from Murage");
}, 60_000);

it.each([
  ["no step at all", [{ at: 60, exit: 9 }]],
  ["the step had finished", [step(20, "announced"), step(30, "in_progress"), step(60, "completed"), { at: 200, exit: 9 }]],
  ["one step waited for the owner's answer and one was only announced", [step(20, "announced"), step(30, "announced", "t2"), ask, { at: 400, exit: 9 }]],
])("%s: today's line, and no note", async (_name, steps) => {
  await engine();
  expect((await turn("make the report", steps)).errors).toEqual([CLOSED]);
  await turn("go on", ANSWERED);
  expect(prompts()[1]).not.toContain("Note from Murage");
}, 60_000);
