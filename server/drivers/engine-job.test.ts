// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Which members of a Windows engine job count as accounted for. The real-Windows behaviour is in warm-chat-1030.test.ts.
import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const LAUNCHER = 50, ENGINE = 60, SHIM = 70, MEMBER = 80;
const world = vi.hoisted(() => ({ members: null as number[] | null, list: null as unknown[] | null }));
vi.mock("../procs.ts", async importOriginal => ({ ...await importOriginal<object>(), cliJobExtraPids: () => world.members }));
vi.mock("../engine-exclusion.ts", async importOriginal => ({ ...await importOriginal<object>(), loadExclusionAddon: () => ({ processes: () => world.list }) }));
const { engineStrays, unexplainedJobMembers } = await import("./engine-job.ts");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => { Object.defineProperty(process, "platform", { ...platform, value: "win32" }); vi.stubEnv("SystemRoot", "C:\\Windows"); });
afterAll(() => { Object.defineProperty(process, "platform", platform); vi.unstubAllEnvs(); });

const { join } = await import("node:path");
const HOST = join("C:\\WINDOWS", "System32", "conhost.exe"), TOOL = "C:\\x\\tool.exe";
it.each([
  { name: "a program whose parent has exited", parent: 999, exe: TOOL, extra: [MEMBER] },
  { name: "a program started by a connection's own process", parent: SHIM, exe: TOOL, extra: [MEMBER] },
  { name: "a program only named like the console host", parent: SHIM, exe: "C:\\x\\conhost.exe", extra: [MEMBER] },
  { name: "a console host of an unexplained program", parent: 999, exe: HOST, extra: [MEMBER] },
  { name: "a console host whose program cannot be read", parent: SHIM, exe: null, extra: [MEMBER] },
  { name: "a console host whose parent's number was reused", parent: SHIM, exe: HOST, seq: 1, extra: [MEMBER] },
  { name: "a console host without a creation order", parent: SHIM, exe: HOST, seq: null, extra: [MEMBER] },
  { name: "the console host of a connection's own process", parent: SHIM, exe: HOST, extra: [] },
  { name: "the launcher's own child", parent: LAUNCHER, exe: HOST, extra: [] },
  { name: "a program that ended after the job was read, and may have started another", parent: 999, exe: "", extra: [MEMBER] },
  { name: "a launcher's child that is no console host", parent: LAUNCHER, exe: TOOL, extra: [] },
])("unexplained after the connections are known: $name -> $extra", async ({ parent, exe, seq = 9, extra }) => {
  const row = (pid: number, ppid: number, order: number | null, program: string | null = TOOL) => ({ pid, ppid, start: 13_000_000_000, seq: order, exe: program, argv: [], mine: true });
  world.members = [SHIM, MEMBER];
  world.list = [row(LAUNCHER, 1, 2), row(ENGINE, LAUNCHER, 3), row(SHIM, ENGINE, 4), row(MEMBER, parent, seq, exe)];
  expect(await unexplainedJobMembers({ pid: LAUNCHER } as ChildProcess, new Set([SHIM]))).toEqual(extra);
});

it("a job or a process list that cannot be read is never an empty answer", async () => {
  world.members = null; world.list = [];
  expect(await engineStrays({ pid: LAUNCHER } as ChildProcess, ENGINE)).toBeNull();
  expect(await unexplainedJobMembers({ pid: LAUNCHER } as ChildProcess, new Set())).toBeNull();
  world.members = [MEMBER]; world.list = null;
  expect(await unexplainedJobMembers({ pid: LAUNCHER } as ChildProcess, new Set())).toBeNull();
});
