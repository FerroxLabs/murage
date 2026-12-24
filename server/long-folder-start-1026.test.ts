// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN r281 (5): an error on the output pipe of a real child is logged, whatever it is, and never ends the process; and a folder past 258
// characters is refused only when Windows itself refuses a start there (a drive with short names still starts it).
import { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { folderStartsPrograms } from "./bot-folder.ts";
import { execCli, spawnCli } from "./procs.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) removeTempDirSync(root); });
function folder(): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "ls-")));
  roots.push(path);
  return path;
}

/** The errors nobody handled while `act` ran, and the warnings it logged. */
async function watched(act: () => Promise<void>): Promise<{ loose: string[]; logged: string[] }> {
  const loose: string[] = [], logged: string[] = [], before = process.listeners("uncaughtException");
  vi.spyOn(console, "warn").mockImplementation((...line) => { logged.push(line.join(" ")); });
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => { loose.push(error.message); });
  try { await act(); }
  finally { process.removeAllListeners("uncaughtException"); for (const listener of before) process.on("uncaughtException", listener as never); }
  return { loose, logged };
}

it.each(["stdout", "stderr"] as const)("an engine's %s error is logged and never left unhandled", async (pipe) => {
  const seen = await watched(async () => {
    const child = spawnCli(process.execPath, ["-e", ""], { cwd: folder(), env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    child[pipe].destroy(new Error("read ENOTCONN"));
    await new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(seen.loose).toEqual([]);
  expect(seen.logged.filter((line) => line.includes("read ENOTCONN"))).toHaveLength(1);
});

it("a probe's pipe error is logged and never left unhandled", async () => {
  const spawn = (ChildProcess.prototype as any).spawn;
  vi.spyOn(ChildProcess.prototype as any, "spawn").mockImplementation(function (this: any, ...args: unknown[]) {
    const result = spawn.apply(this, args);
    this.stdout.destroy(new Error("read ENOTCONN"));
    return result;
  });
  const seen = await watched(async () => {
    await new Promise<void>((resolve) => execCli(process.execPath, ["-e", ""], { cwd: folder(), env: process.env, timeout: 20_000, absoluteExecutable: true }, () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(seen.loose).toEqual([]);
  expect(seen.logged.filter((line) => line.includes("read ENOTCONN"))).toHaveLength(1);
});

// The refusal itself runs on real Windows in long-folder-1026-api.test.ts. Here: it never refuses more than Windows does.
it.each([
  ["a folder of 258 characters is never tried", "win32", 258, "ENOENT", true, 0],
  ["one Windows starts by its short name is kept", "win32", 300, undefined, true, 1],
  ["one Windows refuses is refused", "win32", 259, "ENOENT", false, 1],
  ["one Windows calls too long is refused", "win32", 300, "ENAMETOOLONG", false, 1],
  ["a slow try refuses nothing", "win32", 300, "ETIMEDOUT", true, 1],
  ["Mac and Linux have no such limit", "linux", 300, "ENOENT", true, 0],
] as const)("the folder check: %s", (_name, platform, length, code, starts, tried) => {
  const cwd = "C:\\".padEnd(length, "d"), tries: string[] = [];
  expect(folderStartsPrograms(cwd, platform, (path) => { tries.push(path); return code; })).toBe(starts);
  expect(tries).toEqual(Array(tried).fill(cwd));
});
