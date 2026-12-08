import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { admittedFixtureInstance, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-screentool: the Claude CLI builds in its own macOS computer use ("computer-use") and Claude in Chrome
// ("claude-in-chrome") servers. A Murage session listed their tools to the model next to Murage's own
// mcp__computer__screenshot; asked for a screenshot, the model loaded the built-in through ToolSearch and the call
// answered "Unknown tool" (Sean's Mac, RC13 d4ae279ed2, No limits). Every Claude turn denies both, at every level.
import { chmodSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { ClaudeDriver } from "./claude.ts";

vi.mock("node:child_process", async original => (await import("../testing/exec-check-spy.ts")).withExecCheckSpy(await original()));
// Written out, not imported, so this file loads on the pre-fix base and fails at its own assertions.
const BUILTIN_DENY = ["mcp__computer-use", "mcp__claude-in-chrome"];
const cli = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));
let root: string, instance: ProviderInstance | undefined, recorder: EventRecorder | undefined;
beforeEach(() => { ensureDirs(); root = realpathSync(mkdtempSync(join(tmpdir(), "claude-builtin-servers-"))); chmodSync(cli, 0o755); process.env.CLAUDE_CONFIG_DIR = join(root, "claude-config"); });
afterEach(async () => { recorder?.stop(); await instance?.dispose(); instance = undefined; delete process.env.FAKE_CLAUDE_DUMP; delete process.env.CLAUDE_CONFIG_DIR; removeTempDirSync(root); });

type Dump = { argv: string[]; mcpConfig?: { mcpServers: Record<string, unknown> } };
const dumpOf = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Dump;
const flag = (dump: Dump, name: string): string[] => {
  const at = dump.argv.indexOf(name);
  return at < 0 ? [] : dump.argv[at + 1]!.split(",");
};
const open = async () => {
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Fixture", enabled: true, environment: {}, config: { cli, permissionMode: "acceptEdits" } }));
  recorder = recordEvents(instance.adapter);
};
const LOCAL_COMPUTER = { command: "/opt/cua driver/cua-driver", args: ["mcp", "--embedded"], env: { CUA_DRIVER_EMBEDDED: "1" }, platform: "darwin", generation: "generation-1", scope: "local-computer" };
const send = async (turn: Record<string, unknown>) => {
  const dump = join(root, `argv-${Math.random().toString(36).slice(2)}.json`);
  process.env.FAKE_CLAUDE_DUMP = dump;
  await instance!.adapter.sendTurn(fixtureMountTurn({ threadId: "t", cwd: fixtureBotFolder(), text: "Take a screenshot of the Murage window", ...turn } as never));
  expect(await recorder!.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
  return dumpOf(dump);
};

// Ask/Auto (routeAsks + stop line) and No limits (Sean's turn: "claude exec floor reason=no-limits"), owner and non-owner.
const LEVELS = [
  { name: "auto", turn: { permissionNow: () => ({ stopLine: true, routeAsks: true }) } },
  { name: "no-limits", turn: { noLimits: true, permissionNow: () => ({ noLimits: true, stopLine: true, routeAsks: true }) } },
  { name: "non-owner", turn: { warmIdentity: { botId: "b1", audience: "non-owner" }, permissionNow: () => ({ stopLine: true, routeAsks: true }) } },
];
for (const level of LEVELS) {
  it(`a computer turn hides the CLI's own computer-use and Chrome servers and keeps Murage's computer: ${level.name}`, async () => {
    await open();
    const dump = await send({ ...level.turn, integrations: { localComputer: LOCAL_COMPUTER } });
    // Murage's own computer server is mounted and is not denied ...
    expect(Object.keys(dump.mcpConfig?.mcpServers ?? {})).toContain("computer");
    const denied = flag(dump, "--disallowedTools");
    expect(denied.filter(rule => rule === "mcp__computer" || rule.startsWith("mcp__computer__"))).toEqual([]);
    // ... and the two built-ins that answer "Unknown tool" are.
    expect(denied).toEqual(expect.arrayContaining(BUILTIN_DENY));
  });
}

it("a turn with no Murage mount still hides the CLI's own servers", async () => {
  await open();
  const dump = await send({ noLimits: true, permissionNow: () => ({ noLimits: true }) });
  expect(flag(dump, "--disallowedTools")).toEqual(expect.arrayContaining(BUILTIN_DENY));
});

it("an owner's own server named computer-use keeps its tools; the Chrome built-in is still hidden", async () => {
  await open();
  const own = { command: process.execPath, args: ["fixture-owner-computer-use"], env: {} };
  const dump = await send({ noLimits: true, permissionNow: () => ({ noLimits: true }), integrations: { custom: { "computer-use": own } } });
  expect(Object.keys(dump.mcpConfig?.mcpServers ?? {})).toContain("computer-use");
  const denied = flag(dump, "--disallowedTools");
  expect(denied).not.toContain("mcp__computer-use");
  expect(denied).toContain("mcp__claude-in-chrome");
});

// MAIN-RULING 2026-11-30T18:45Z SCREENTOOL: the owner's own Claude in Chrome (CLAUDE_CODE_ENABLE_CFC in their
// settings env or environment) is merged in after --strict-mcp-config: on the real CLI 2.1.332 it starts its server
// and writes six browser native-host manifests on every spawn even with the deny above. Every Claude spawn that
// reads the owner's settings passes --no-chrome: turns at every level and the one-shot review/learning call.
for (const level of LEVELS) {
  it(`a turn starts the CLI with --no-chrome so the owner's Claude in Chrome never starts: ${level.name}`, async () => {
    await open();
    const dump = await send({ ...level.turn, integrations: { localComputer: LOCAL_COMPUTER } });
    expect(dump.argv).toContain("--no-chrome");
  });
}

it("a turn with no Murage mount still starts the CLI with --no-chrome", async () => {
  await open();
  const dump = await send({ noLimits: true, permissionNow: () => ({ noLimits: true }) });
  expect(dump.argv).toContain("--no-chrome");
});

it("the one-shot review call starts the CLI with --no-chrome", async () => {
  await open();
  const dump = join(root, "review.json");
  process.env.FAKE_CLAUDE_DUMP = dump;
  await instance!.generateText!("fixture review", undefined, fixtureBotFolder());
  expect(dumpOf(dump).argv).toContain("--no-chrome");
});

it("a CLI that does not know --no-chrome is an update to offer, not a failed turn", async () => {
  process.env.FAKE_CLAUDE_REFUSE = "unknown-option-no-chrome";
  try {
    await open();
    await instance!.adapter.sendTurn(fixtureMountTurn({ threadId: "t-old", cwd: fixtureBotFolder(), text: "hi" } as never));
    const done = await recorder!.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "update_required" });
  } finally { delete process.env.FAKE_CLAUDE_REFUSE; }
});
