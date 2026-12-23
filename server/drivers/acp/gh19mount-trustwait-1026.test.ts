// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: ACP driver prompt write (acp/core.ts afterSetup), lane q1026-gh19mount (H240).
// Consumer: direct-turn ledger lease (ledger-refusal.ts), which turns the driver's refusal into the one refusal row.
// H240 (ASTRA :26383, MAIN-RULING :26421 (1)): a delegated turn needs its agents mount when the prompt goes out, not only when the
// MCP gate looked. The gate passes with the mount live; the folder-trust card then holds the first prompt, and the agents child exits
// during that wait. The relay marks the mount unavailable and leaves the turn running, so the prompt must still be refused.
// Real Fuigo driver on the fake engine's wire (real mount relay and children, real fenced submit). It is built from the shipped Fuigo
// support table plus only the setup boundary's observation seam (AcpSupport.observeSetup, core.ts), so the drop waits for the gate's
// own record instead of a fixed delay.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { fixtureMountTurn } from "../../testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { createAcpDriver, resetAcpMcpReadinessForTests } from "./core.ts";
import { fuigoAcpSupport } from "./fuigo.ts";
import type { AcpSetupRecord } from "./setup-boundary.ts";
import * as native from "../engine-input.ts";

const CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const REFUSAL_LINE = "I stopped this turn because some of its context is no longer available.";
/** Writes its ready marker at once and stays up. */
const MARKS = ["-e", "require('node:fs').writeFileSync(process.env.MURAGE_MCP_LISTED_FILE, String(Date.now())); process.stdin.resume()"];
/** Writes its ready marker at once, then exits as soon as the file named by its argument exists. */
const marksThenExits = (dropFile: string) => ["-e", "const fs = require('node:fs'); fs.writeFileSync(process.env.MURAGE_MCP_LISTED_FILE, String(Date.now()));"
  + " process.stdin.resume(); setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(1); }, 20);", dropFile];
let root: string, instance: ProviderInstance | undefined;
let wire: any[], warned: string[], setups: AcpSetupRecord[];
beforeEach(() => {
  resetAcpMcpReadinessForTests();
  ensureDirs(); chmodSync(CLI, 0o755);
  root = realpathSync(mkdtempSync(join(tmpdir(), "gh19mount-trustwait-")));
  mkdirSync(join(root, ".fuigo"), { recursive: true }); writeFileSync(join(root, ".fuigo", "auth.json"), "{}");
  wire = []; warned = []; setups = [];
  const submit = native.fencedSubmit;
  // Observation only: every frame still goes through the real fenced submit.
  vi.spyOn(native, "fencedSubmit").mockImplementation((turn, write, serialized, validate) =>
    submit(turn, () => {
      if (serialized) wire.push(JSON.parse(serialized));
      return write();
    }, serialized, validate));
  const warn = console.warn;
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(" ")); warn(...args); });
});
afterEach(async () => {
  await instance?.dispose(); instance = undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await removeTempDir(root);
});
const prompts = () => wire.filter(frame => frame.method === "session/prompt");
const until = async (what: string, ok: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; !ok(); await new Promise(resolve => setTimeout(resolve, 20)))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

async function run(drop: boolean) {
  const driver = createAcpDriver({ ...fuigoAcpSupport, observeSetup: record => { setups.push({ ...record }); } });
  instance = await driver.create({ instanceId: "gh19mount-trustwait", displayName: "Fuigo", enabled: true,
    environment: { HOME: root, FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_CONNECT: "1" },
    config: { cli: CLI, fullAuto: false } });
  const records = recordEvents(instance.adapter);
  const cwd = fixtureBotFolder();
  const dropFile = join(root, "agents-exit");
  const threadId = `gh19mount-trustwait-${drop ? "drop" : "kept"}`;
  const sent = await instance.adapter.sendTurn({
    ...fixtureMountTurn({ threadId, cwd, text: "hello", warmIdentity: { botId: "gh19mount-bot", audience: "owner", decidedOwner: true },
      integrations: { memory: { command: process.execPath, args: MARKS, env: {} }, agents: { command: process.execPath, args: marksThenExits(dropFile), env: {} } },
      folderTrust: { key: cwd, folder: cwd, sources: ["AGENTS.md"], trustKeys: [], rejects: [] } } as never),
    requiresAgentsMount: true,
  });
  // The open generation 2 card holds the first prompt with no timer, so the turn sits in the wait until it is answered.
  const opened = await records.until(e => e.type === "request.opened", 20_000) as unknown as { requestId: string; questions: Array<{ options: Array<{ label: string }> }> };
  // The setup boundary hands its record over only after the MCP gate passed, right before the trust and card waits: the drop comes
  // strictly after the gate saw the agents mount live, and the card keeps the prompt held meanwhile.
  await until("the MCP gate to pass (setup record)", () => setups.length > 0);
  expect(setups.map(record => record.mcpOutcome), "the gate passed with the mounts live").toEqual(["ready"]);
  expect(prompts().length, "the card holds the prompt").toBe(0);
  if (drop) {
    writeFileSync(dropFile, "");
    await until("the relay to mark the agents mount unavailable", () => warned.some(line => line.startsWith("[mount-relay] mount unavailable")));
  }
  expect(existsSync(dropFile)).toBe(drop);
  await instance.adapter.respondToRequest(threadId, opened.requestId,
    { behavior: "answer", answers: [{ id: "folderTrust", selected: [opened.questions[0]!.options[0]!.label] }] } as never);
  const done = await records.until(e => e.type === "turn.completed" && e.turnId === sent.turnId, 40_000) as { ok?: boolean; stopReason?: string };
  const refusals = records.events.filter(event => event.type === "runtime.error" && event.message === REFUSAL_LINE).length;
  return { ok: done.ok, stopReason: done.stopReason, prompts: prompts().length, refusals };
}

describe("H240: a delegated ACP turn whose agents mount drops during the folder-trust wait is refused before the prompt", () => {
  it("W1 agents mount lost during the wait: no session/prompt, the turn ends memory-refused with the refusal line", async () => {
    expect(await run(true), "a delegated prompt never goes out without its agents mount").toEqual({ ok: false, stopReason: "memory-refused", prompts: 0, refusals: 1 });
  }, 90_000);
  it("C1 control: the same delegated turn with the agents mount kept is prompted and completes", async () => {
    expect(await run(false)).toMatchObject({ ok: true, prompts: 1, refusals: 0 });
  }, 90_000);
});
