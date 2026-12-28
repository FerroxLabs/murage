// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A stopped reply keeps the text already shown (reply-kept-at-quit-api.test.ts), but never when Murage itself took the turn's memory
// back: here the turn's lease owns that refusal, no driver site saw it, and its close stops the turn in the middle of a text block.
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { closeTurnLineage } from "../memory/lineage-write.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { refusalFor } from "./engine-input.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const CLIS = { claude: join(TESTING, "fake-claude-cli.ts"), codex: join(TESTING, "fake-codex-app-server.ts") };
let dir = "", instance: ProviderInstance | undefined, recorder: EventRecorder | undefined;
beforeEach(() => { ensureDirs(); for (const cli of Object.values(CLIS)) chmodSync(cli, 0o755); dir = mkdtempSync(join(tmpdir(), "reply-refused-")); });
afterEach(async () => { recorder?.stop(); await instance?.dispose().catch(() => {}); instance = undefined; await removeTempDir(dir); });

const start = async (engine: keyof typeof CLIS, threadId: string) => {
  const common = { instanceId: threadId, displayName: engine, environment: { FAKE_ENGINE_END_DIR: dir }, enabled: true };
  instance = engine === "claude" ? await ClaudeDriver.create({ ...common, config: { cli: CLIS.claude, permissionMode: "acceptEdits" } })
    : await CodexDriver.create({ ...common, config: { cli: CLIS.codex, fullAuto: false } });
  recorder = recordEvents(instance.adapter);
  const input = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: `__fixture_end_text_${threadId}__` });
  const { turnId } = await instance.adapter.sendTurn(input);
  await recorder.until(event => event.type === "content.delta" && event.streamKind === "assistant_text");
  expect(existsSync(join(dir, "prompts.jsonl"))).toBe(true);
  const saved = () => recorder!.events.filter(event => event.type === "item.completed" && event.itemType === "assistant_text").length;
  return { input, turnId, saved, done: () => recorder!.until(event => event.type === "turn.completed" && event.turnId === turnId) };
};

it.each(["claude", "codex"] as const)("%s: a turn whose memory was taken back saves none of its unfinished text", async (engine) => {
  const threadId = `refused-${engine}`, turn = await start(engine, threadId);
  const refusal = refusalFor(Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" }), "lease.ledger",
    { engine, threadId, binding: turn.input.releaseBinding!, kind: "turn", target: undefined })!;
  expect(refusal.noClaim(), "the lease owns the close").toBe(true);
  closeTurnLineage(turn.input.releaseBinding!.turn);
  const closed = refusal.close(async () => { await instance!.adapter.interruptTurn(threadId); return { confirmed: true }; });
  await turn.done(); await closed;
  expect(turn.saved()).toBe(0);
}, 60_000);

it.each(["claude", "codex"] as const)("%s: the same turn with its memory in order keeps the text when it is stopped", async (engine) => {
  const threadId = `kept-${engine}`, turn = await start(engine, threadId);
  await instance!.adapter.interruptTurn(threadId);
  await turn.done();
  expect(turn.saved()).toBe(1);
}, 60_000);
