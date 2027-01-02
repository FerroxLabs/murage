// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import { pidAlive } from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { CliMountRelay } from "./cli-mount-relay.ts";
import { createWarmPool } from "./warm-pool.ts";

it("the relay identifies its running tool and releases the tool's working folder on retirement", async () => {
  ensureDirs();
  const root = mkdtempSync(join(tmpdir(), "relay-"));
  onTestFinished(() => removeTempDir(root));
  const cwd = mkdtempSync(join(root, "working-"));
  const file = join(root, "started");
  const turn = fixtureMountTurn({ threadId: "chat", text: "hello", cwd, hostPowerOwnerTurn: true }, undefined, { ownerTurn: true });
  const tool = fileURLToPath(new URL("../testing/fake-idle-mcp.mjs", import.meta.url));
  const relay = await CliMountRelay.create(turn, {
    one: { command: process.execPath, args: [tool], env: { FIXTURE_REVISION_RECEIPT: file, FIXTURE_OUTLIVE_TRANSPORT: "1" } },
  }, {}, null);
  let pid: number;
  try {
    await expect.poll(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n")).toBe(true);
    pid = JSON.parse(readFileSync(file, "utf8")).pid;
    expect(pidAlive(pid)).toBe(true);
    expect.soft(relay.mountChildPid("one")).toBe(pid);
  } finally {
    expect(await relay.finish()).toBe(true);
  }
  expect(pidAlive(pid)).toBe(false);
  expect(relay.mountChildPid("one")).toBeUndefined();
  rmdirSync(cwd);
});

it.each(["claude", "acp"] as const)("Windows keeps an idle %s until fifteen minutes after the end of its last answer, focus or not", async engine => {
  const platform = process.platform;
  vi.useFakeTimers();
  onTestFinished(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.useRealTimers();
  });
  Object.defineProperty(process, "platform", { value: "win32" });
  const pool = createWarmPool({
    env: {}, measure: async () => new Map([[process.pid, 1024]]), freemem: () => 8 * 1024 ** 3,
    totalmem: () => 16 * 1024 ** 3, sampleFree: async () => {}, log: () => {},
  });
  const threadId = "chat";
  const member = {};
  const close = vi.fn();
  pool.noteTurn({ audience: "owner", botId: "bot" }, threadId);
  pool.sent(threadId);
  await vi.advanceTimersByTimeAsync(12 * 60_000); // a long answer: its time does not count
  await pool.markIdle(member, { engine, threadId, pid: () => process.pid, close });
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  pool.warmIntent(threadId, "bot");
  await vi.advanceTimersByTimeAsync(6 * 60_000 - 1);
  expect(close, "inside the fifteen minutes").not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_001); // the check runs one second past the window
  expect(close, "past the fifteen minutes").toHaveBeenCalledOnce();
});
