// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The real I/O meter addon exists on Linux, macOS and Windows, and each system builds it its own way (server/memory/testing/native-meter-build.ts).
// A gate file listed for macOS or Windows that carries its own compile line stops before its first test there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import * as builder from "./memory/testing/native-meter-build.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const compile = vi.hoisted(() => ({ calls: null as null | Array<[string, string[]]> }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    if (compile.calls === null) return actual.execFileSync(...args);
    compile.calls.push([String(args[0]), args[1] as string[]]);
    return Buffer.alloc(0);
  } };
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "native-meter-build-")); dirs.push(dir); return dir; };
const realPlatform = process.platform;
const onPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: platform, configurable: true });
afterEach(() => {
  onPlatform(realPlatform); compile.calls = null; vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

/** Files that compile the addon themselves on Linux only: what holds that compile back on the other systems, as written in the file. */
const LINUX_BRANCH: Record<string, string> = {
  "server/engine-exclusion-meter-native.test.ts": 'if (process.platform === "linux") {',
  "server/wal-seam-spawn-behaviour.test.ts": 'describe.skipIf(process.platform !== "linux")("B19m-p4:',
};

it("every gate file listed for macOS or Windows gets the meter addon in a way that works there", () => {
  const listed = readFileSync(join(ROOT, "ci/gate-tests.txt"), "utf8").split("\n").filter(line => line && !line.startsWith("#")).map(line => line.split("\t"));
  const wrong: string[] = [];
  let compiling = 0;
  for (const [path, systems] of listed) {
    if (!path || !systems || systems === "linux" || !existsSync(join(ROOT, path))) continue;
    const source = readFileSync(join(ROOT, path), "utf8");
    if (!/execFileSync\(\s*["']cc["']/.test(source) || !source.includes("native/engine-exclusion/exclusion.c")) continue;
    compiling++;
    // This builds a standalone event harness from C on stdin, with a separate MSVC branch.
    if (path === "scripts/button-watch.test.mjs") {
      expect(source.match(/execFileSync\(\s*["']cc["']/g)).toHaveLength(1);
      const [windows, other] = source.split('if (process.platform === "win32") {')[1]!.split("} else {");
      expect(windows).toContain('msvcCommand("cl.exe",');
      expect(windows).toContain("execFileSync(cl.command, cl.args,");
      expect(other).toMatch(/execFileSync\("cc", \["-std=c11", "-Wall", "-Werror", "-x", "c", "-", "-o", binary\], \{ input \}\)/);
      continue;
    }
    const branch = LINUX_BRANCH[path];
    if (branch ? source.includes(branch) : systems === "linux+mac" && source.includes('"dynamic_lookup"')) continue;
    wrong.push(`${path} (${systems})`);
  }
  expect(compiling, "the scan still finds the files that compile for themselves").toBeGreaterThanOrEqual(Object.keys(LINUX_BRANCH).length);
  expect(wrong, "use buildNativeMeter or stageNativeMeter").toEqual([]);
});

it.each([["darwin", ["-bundle", "-undefined", "dynamic_lookup"], ["-shared"]], ["linux", ["-shared"], ["-bundle"]]] as const)(
  "the shared builder links for %s", (platform, has, lacks) => {
  const dir = temp();
  onPlatform(platform); compile.calls = [];
  expect(builder.buildNativeMeter(dir)).toBe(join(dir, "engine-exclusion.node"));
  expect(compile.calls).toHaveLength(1);
  const [command, args] = compile.calls[0]!;
  expect(command).toBe("cc");
  expect(args).toEqual(expect.arrayContaining([...has]));
  for (const flag of lacks) expect(args).not.toContain(flag);
});

it("on Windows the addon the job built is used and staged under the name the server loads, and nothing is compiled", () => {
  const built = builder.buildNativeMeter(temp()), stage = temp();
  onPlatform("win32"); compile.calls = [];
  vi.stubEnv("MURAGE_TEST_NATIVE_ADDON", built);
  expect(builder.buildNativeMeter(stage)).toBe(built);
  const staged = builder.stageNativeMeter(stage);
  expect(staged).toBe(join(stage, "engine-exclusion.node"));
  expect(readFileSync(staged).equals(readFileSync(built))).toBe(true);
  expect(compile.calls).toEqual([]);
});

it("the addon staged on this system loads and carries the meter", () => {
  // In its own process: Windows keeps a loaded addon's file locked for as long as the process lives.
  const script = `const a = require(${JSON.stringify(builder.stageNativeMeter(temp()))}); process.stdout.write(JSON.stringify([a.version(), a.ioGrantSnapshot().pageSize]));`;
  const [version, page] = JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" })) as [number, number];
  expect(version).toBeGreaterThan(0);
  expect(page).toBeGreaterThanOrEqual(4096);
});
