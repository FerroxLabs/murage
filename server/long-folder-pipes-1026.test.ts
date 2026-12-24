// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN r289 (4): on real Windows ONE engine start in a folder past the path limit left THREE `read ENOTCONN` nobody handled: stdout, stderr
// and the launcher's report pipe. The refusal is taken out here, so the start really happens and the listener alone must hold: 0 of 3 loose,
// all three in the log, and the child still reports its own failure.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.hoisted(() => vi.resetModules());
vi.mock("./bot-folder.ts", async (original) => {
  const actual = await original<typeof import("./bot-folder.ts")>();
  return { ...actual, programFolderOrThrow: actual.botFolderOrThrow };
});
const { engineJob, spawnCli } = await import("./procs.ts");
const { checkpointsEnabled, snapshot } = await import("./checkpoints.ts");
const { removeTempDirSync } = await import("./testing/cleanup.ts");

const windows = process.platform === "win32";
/** A folder past the limit, `act` in it, and what nobody handled or the log took meanwhile. */
async function inLongFolder(act: (cwd: string) => Promise<void>): Promise<{ loose: string[]; logged: string[] }> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "l3-")));
  const cwd = join(root, "d".repeat(120), "e".repeat(120));
  mkdirSync(cwd, { recursive: true });
  const loose: string[] = [], logged: string[] = [], before = process.listeners("uncaughtException");
  const warn = vi.spyOn(console, "warn").mockImplementation((...line) => { logged.push(line.join(" ")); });
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => { loose.push(error.message); });
  try { await act(cwd); await new Promise((resolve) => setTimeout(resolve, 2_000)); }
  finally {
    process.removeAllListeners("uncaughtException");
    for (const listener of before) process.on("uncaughtException", listener as never);
    warn.mockRestore();
    removeTempDirSync(root);
  }
  return { loose, logged };
}

it.runIf(windows)("a failed engine start leaves none of its three pipe errors unhandled, and each is logged", async () => {
  const reported: string[] = [];
  const seen = await inLongFolder(async (cwd) => {
    const child = spawnCli(process.execPath, ["-e", ""], { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] }, engineJob({ ownerTurn: true }));
    child.on("error", (error) => { reported.push(String((error as NodeJS.ErrnoException).code)); });
  });
  expect(seen.loose).toEqual([]);
  expect(seen.logged.filter((line) => line.includes("read ENOTCONN"))).toHaveLength(3);
  expect(reported).toContain("ENOENT");
}, 30_000);

it.runIf(windows)("the checkpoint before a turn starts no git in such a folder", async () => {
  expect(await checkpointsEnabled("long-folder-bot", realpathSync.native(process.cwd())), "this machine has no git").toBe(true);
  const seen = await inLongFolder(async (cwd) => { expect(await snapshot("long-folder-bot", cwd, "turn")).toBeNull(); });
  expect(seen.loose).toEqual([]);
}, 60_000);
